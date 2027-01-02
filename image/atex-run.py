#!/usr/bin/env python3
"""atex-run: the only entry point of the atex image.

Stream protocol v1 (issue #3).
stdin:  tar with `.atex/job.json` ({v: 1, main, engine, variants, dateEpoch, shellEscape, latexmkrc, fresh}),
        sources under `src/` and extras under `ext/<as>/`.
stdout: tar with `result.json`, `out/<name>.pdf` (only when every variant built), `log/<name>.log`, `deps/<name>.fls`.
The /work volume keeps `src/` and the intermediates between builds; sources missing from a new snapshot are deleted.
stderr: progress (latexmk output).
Optional job fields (issue #5), refused by older images as unsupported fields:
  check: true   adds check/<name>.{pdfinfo,pdffonts,chktex}.txt, check/<name>.bbox.html, aux/<name>.aux and links/<name>.json after a successful build,
                and result.json "tools": [{path, exitCode, marked?}] (124 timeout, 127 tool missing; marked: ChkTeX ran with CHKTEX_FORMAT) so the host never reads a failed tool as clean.
                A link of links/<name>.json has "list": true in a list of figures or tables, and null when the build does not show whether it is in one.
  render: {first, last, dpi, sheet, floatSheet?}   adds render/<name>-<page>.png (first variant only) and render/<name>-sheet.png.
  bbl: true      (issue #11) adds bbl/<name>.bbl after a successful build, when the build left one.
  bibtex: false  (issue #11) runs latexmk with -bibtex-: no BibTeX or Biber, a .bbl among the sources is used as is.
  mode: "compare"   takes cmp/a.pdf and cmp/b.pdf instead of sources and returns compare/a.txt and compare/b.txt.
  mode: "pandoc"    (issue #10) takes md/manuscript.md instead of sources and returns pandoc/body.tex (LaTeX, natbib
                    citations) and pandoc/ast.json (pandoc JSON).
Exit: 0 built, 1 document failure (tar still written), 2 bad job or input tar (no tar written; stderr names the cause and next step).
Caps: input entries and bytes, and each output artifact (oversize artifacts are omitted and listed in result.json).
"""
import contextlib
import gzip
import hashlib
import io
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import tarfile
import time
import zlib

WORK = os.environ.get("ATEX_WORK", "/work")
SRC = os.path.join(WORK, "src")
EXT = os.path.join(WORK, "ext")
MANIFEST = os.path.join(WORK, "sources.json")
# The ChkTeX format atex asks for; the host knows its lines by the mark at the start (issue #78). A .chktexrc can set another
# format, which no flag undoes. The numbers come first and a tab ends the file name, since a name can have ":1:2:3:" in it.
CHKTEX_FORMAT = "atex-chktex:%l:%c:%n:%f\t%m\n"
ENGINES = {"pdflatex": "-pdf", "xelatex": "-xelatex", "lualatex": "-lualatex"}
JOB_KEYS = {"v", "main", "engine", "variants", "dateEpoch", "shellEscape", "latexmkrc", "fresh", "check", "render", "beamer", "bbl", "bibtex"}
COMPARE_KEYS = {"v", "mode"}
COMPARE_INPUTS = ("cmp/a.pdf", "cmp/b.pdf")
MODE_INPUTS = {"compare": COMPARE_INPUTS, "pandoc": ("md/manuscript.md",)}
RENDER_PAGES_MAX = 20
# Lists of figures and tables that a build reads back: LaTeX's own, those of minitoc by part, chapter and section (the short names
# are of its shortext option), and the partial ones of titletoc.
LIST_FILE = re.compile(r"\.(?:lo[ft]|[mps]l[ft][0-9]*|[FTGUHV][0-9]+)$")
# Uncompressed. 150 pages take about 5 MiB.
# The characters of PDFDocEncoding with another code than in Unicode. 0x9f has none, and qpdf shows it as the replacement character.
PDFDOC = {**dict(zip("˘ˇˆ˙˝˛˚˜", range(0x18, 0x20))), **dict(zip("•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž", range(0x80, 0x9f))), "�": 0x9f, "€": 0xa0}
SYNCTEX_MAX = 256 << 20
TOOL_TIMEOUT = 120
NAME = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
OPTION = re.compile(r"^[A-Za-z0-9=._-]{1,64}$")
CLASS = re.compile(r"\\documentclass\s*(?:\[[^\]]*\])?\s*\{\s*([A-Za-z0-9._-]+)\s*\}")
JOB_MAX = 1 << 20
# Input caps sit above the host snapshot defaults (200 MiB, 5,000 files; #3) so a valid snapshot always fits.
INPUT_BYTES_MAX = 256 << 20
INPUT_ENTRIES_MAX = 10_000
# Raw stdin budget, enforced before tarfile parses anything: member data plus generous header room per entry.
HEADER_ROOM = 8 << 10
# Output caps per artifact; an oversize artifact is omitted and listed in result.json.
OUTPUT_MAX = {"pdf": 512 << 20, "log": 64 << 20, "fls": 16 << 20, "txt": 16 << 20, "html": 64 << 20, "aux": 16 << 20, "nav": 16 << 20, "png": 32 << 20,
              "tex": 16 << 20, "json": 64 << 20, "bbl": 16 << 20}
PROTOCOL = "send the tar stream atex builds (stream protocol v1, issue #3)"
SHRINK = "exclude large or generated files from the snapshot ([snapshot] exclude in atex.toml)"
OVERSIZE_NEXT = {
    "pdf": "reduce embedded image sizes or split the document so the PDF fits the cap",
    "log": "fix the warnings that flood the log (see the first errors in the latexmk output)",
    "fls": "reduce the number of input files the build reads",
    "txt": "reduce the number of pages or fonts in the PDF",
    "html": "reduce the amount of text in the PDF",
    "aux": "reduce the number of labels and references",
    "nav": "split the deck into smaller projects",
    "png": "render fewer pages or use a lower --dpi",
    "tex": "shorten the manuscript",
    "json": "shorten the manuscript",
    "bbl": "reduce the number of references",
}


class Budget:
    """A read-only stream that refuses to read past a byte budget, so no input is unbounded."""

    def __init__(self, raw, limit):
        self.raw, self.left = raw, limit

    def read(self, n=-1):
        if self.left <= 0:
            raise InputError(f"input stream exceeds {(INPUT_BYTES_MAX + INPUT_ENTRIES_MAX * HEADER_ROOM) >> 20} MiB", SHRINK)
        data = self.raw.read(self.left if n is None or n < 0 else min(n, self.left))
        self.left -= len(data)
        return data


class InputError(Exception):
    def __init__(self, cause, next_step=PROTOCOL):
        super().__init__(cause)
        self.next_step = next_step


def safe_rel(name):
    """Return the normalized path under src/ or ext/<as>/, or None for the job entry; reject anything else."""
    if name.startswith("/") or "\\" in name:
        raise InputError(f"input tar entry {name!r} is absolute or uses backslashes")
    norm = posixpath.normpath(name)
    if norm == ".atex/job.json":
        return None
    if any(norm in inputs for inputs in MODE_INPUTS.values()):
        return norm
    parts = norm.split("/")
    if ".." in parts or parts[0] not in ("src", "ext") or (parts[0] == "ext" and (len(parts) < 2 or not NAME.match(parts[1]))):
        raise InputError(f"input tar entry {name!r} is outside src/ and ext/<as>/")
    return norm


def read_input(stdin=None):
    job = None
    total = 0
    received = []
    stream = Budget(stdin or sys.stdin.buffer, INPUT_BYTES_MAX + INPUT_ENTRIES_MAX * HEADER_ROOM)
    with tarfile.open(fileobj=stream, mode="r|") as tar:
        for count, member in enumerate(tar, 1):
            total += max(member.size, 0)
            if count > INPUT_ENTRIES_MAX or total > INPUT_BYTES_MAX:
                raise InputError(f"input tar exceeds {INPUT_ENTRIES_MAX} entries or {INPUT_BYTES_MAX >> 20} MiB", SHRINK)
            rel = safe_rel(member.name)
            if rel is None:
                if not member.isfile() or member.size > JOB_MAX:
                    raise InputError(".atex/job.json must be a regular file under 1 MiB")
                job = json.loads(tar.extractfile(member).read().decode("utf-8"))
                check_job(job)
                if job.get("fresh"):
                    shutil.rmtree(SRC, ignore_errors=True)
                shutil.rmtree(EXT, ignore_errors=True)  # extras carry no intermediates; resend them whole
                continue
            if job is None:
                raise InputError("input tar must start with .atex/job.json")
            inputs = MODE_INPUTS.get(job.get("mode"))
            if (rel not in inputs) if inputs else any(rel in v for v in MODE_INPUTS.values()):
                raise InputError(f"input tar entry {member.name!r} does not belong to this job")
            target = os.path.join(WORK, rel)
            if member.isdir():
                if os.path.isfile(target):
                    os.remove(target)
                os.makedirs(target, exist_ok=True)
            elif member.isfile():
                if os.path.isdir(target):
                    shutil.rmtree(target)
                os.makedirs(os.path.dirname(target), exist_ok=True)
                if rel.startswith("src/"):
                    received.append(rel[4:])
                with open(target, "wb") as out:
                    src = tar.extractfile(member)
                    while chunk := src.read(1 << 16):
                        out.write(chunk)
            else:
                raise InputError(f"input tar entry {member.name!r} is not a regular file or directory",
                                 "replace links and special files in the project with regular files")
    if job is None:
        raise InputError("input tar has no .atex/job.json")
    if "mode" in job:
        inputs = MODE_INPUTS[job["mode"]]
        if sorted(received_cmp(WORK, inputs)) != sorted(inputs):
            raise InputError(f"a {job['mode']} job needs {' and '.join(inputs)}")
        return job
    main = job["main"]
    if main not in received:  # a source left from the previous build does not count
        raise InputError(f"job.main {main!r} is not in the snapshot", "set main in atex.toml to a .tex file that exists and is not excluded")
    sync(received)
    return job


def received_cmp(work, inputs=COMPARE_INPUTS):
    return [rel for rel in inputs if os.path.isfile(os.path.join(work, rel))]


def sync(received):
    """Delete sources the previous build received and this one did not; intermediates stay for latexmk."""
    try:
        with open(MANIFEST) as f:
            previous = set(json.load(f))
    except (OSError, ValueError):
        previous = set()
    for rel in sorted(previous - set(received)):
        path = os.path.join(SRC, rel)
        if os.path.isfile(path) and not os.path.islink(path):
            os.remove(path)
    with open(MANIFEST, "w") as f:
        json.dump(sorted(received), f)


def check_job(job):
    if not isinstance(job, dict) or job.get("v") != 1:
        raise InputError("input tar has no .atex/job.json with v: 1")
    if "mode" in job:
        if job["mode"] not in MODE_INPUTS or set(job) - COMPARE_KEYS:
            raise InputError("job.mode must be compare or pandoc, with no build fields", "use an atex release that matches this image (atex env check)")
        return
    unknown = sorted(set(job) - JOB_KEYS)
    if unknown:
        raise InputError(f"job.json has fields this image does not support: {', '.join(unknown)}",
                         "use an atex release that matches this image (atex env check)")
    main = job.get("main")
    if not isinstance(main, str) or not main.endswith(".tex") or main.startswith("/") or ".." in main.split("/"):
        raise InputError("job.main must be a relative .tex path inside the project", "set main in atex.toml to a .tex file inside the project")
    engine = job.get("engine", "pdflatex")
    if not isinstance(engine, str) or engine not in ENGINES:
        raise InputError(f"job.engine must be one of {', '.join(ENGINES)}", "set engine in atex.toml to pdflatex, xelatex or lualatex")
    shell = job.get("shellEscape", "restricted")
    if not isinstance(shell, str) or shell not in ("restricted", "unrestricted"):
        raise InputError("job.shellEscape must be restricted or unrestricted")
    epoch = job.get("dateEpoch", 0)
    if not isinstance(epoch, int) or isinstance(epoch, bool) or epoch < 0:
        raise InputError("job.dateEpoch must be a non-negative integer")
    render = job.get("render")
    if render is not None:
        ints = isinstance(render, dict) and {"first", "last", "dpi", "sheet"} <= set(render) <= {"first", "last", "dpi", "sheet", "frames", "floatSheet"} and all(
            isinstance(render[k], int) and not isinstance(render[k], bool) for k in ("first", "last", "dpi"))
        if not ints or not isinstance(render["sheet"], bool) or not (1 <= render["first"] <= render["last"]) \
                or render["last"] - render["first"] >= RENDER_PAGES_MAX or not (30 <= render["dpi"] <= 300):
            raise InputError(f"job.render needs first <= last (at most {RENDER_PAGES_MAX} pages), dpi 30-300 and sheet true or false")
        if "frames" in render:
            frames = render["frames"]
            if not job.get("beamer") or not isinstance(frames, list) or not (1 <= len(frames) <= RENDER_PAGES_MAX) or any(
                    type(n) is not int or not (1 <= n <= 99999) for n in frames) or len(set(frames)) != len(frames):
                raise InputError("job.render.frames needs up to 20 distinct positive Beamer frame numbers")
        if "floatSheet" in render:
            tiles = render["floatSheet"]
            if not render["sheet"] or not isinstance(tiles, list) or not (1 <= len(tiles) <= 200) or any(
                    not isinstance(tile, dict) or set(tile) != {"page", "label"}
                    or type(tile["page"]) is not int or not (1 <= tile["page"] <= 99999)
                    or not isinstance(tile["label"], str) or not (1 <= len(tile["label"]) <= 200)
                    or any(ord(char) < 32 or ord(char) == 127 for char in tile["label"])
                    for tile in tiles):
                raise InputError("job.render.floatSheet needs sheet true and 1-200 {page, label} tiles with positive pages and plain labels")
    for key in ("latexmkrc", "fresh", "check", "beamer", "bbl", "bibtex"):
        if not isinstance(job.get(key, False), bool):
            raise InputError(f"job.{key} must be true or false")
    variants = job.get("variants", [])
    if not isinstance(variants, list) or len(variants) > 16:
        raise InputError("job.variants must be a list of at most 16 variants")
    names = set()
    for v in variants:
        ok = isinstance(v, dict) and set(v) <= {"name", "classOptions", "beamerNotes"} and isinstance(v.get("name"), str) and NAME.match(v["name"])
        opts = v.get("classOptions", []) if isinstance(v, dict) else None
        if not ok or not isinstance(opts, list) or not all(isinstance(o, str) and OPTION.match(o) for o in opts) or v["name"] in names:
            raise InputError("job.variants entries need a distinct plain name and plain classOptions",
                             "use names and options made of letters, digits, . _ - and =")
        if "beamerNotes" in v and (not job.get("beamer") or v["beamerNotes"] not in ("second-screen", "only")):
            raise InputError("job variant has an invalid Beamer notes mode")
        names.add(v["name"])


def environment(job):
    env = dict(os.environ)
    home = os.path.join(WORK, "home")
    env.update(
        HOME=home,
        TEXMFVAR=os.path.join(WORK, "texmf-var"),
        XDG_CACHE_HOME=os.path.join(WORK, "cache"),
        max_print_line="10000",  # no log wrapping; bibtex refuses values at or above its buf_size (20000)
        error_line="254",
        half_error_line="238",
        SOURCE_DATE_EPOCH=str(job.get("dateEpoch", 0)),
        FORCE_SOURCE_DATE="1",
        # biber is a PAR-packed binary that unpacks and execs from its temp dir; /tmp is noexec.
        PAR_GLOBAL_TMPDIR=os.path.join(WORK, "cache", "par"),
    )
    for path in (home, env["TEXMFVAR"], env["XDG_CACHE_HOME"], env["PAR_GLOBAL_TMPDIR"]):
        os.makedirs(path, exist_ok=True)
    if os.path.isdir(EXT):
        # `//` searches subdirectories; the trailing `:` keeps the default TeX search path.
        search = "".join(f"{os.path.join(EXT, d)}//:" for d in sorted(os.listdir(EXT)))
        env.update(TEXINPUTS=search, BIBINPUTS=search, BSTINPUTS=search)
    return env


def pages(pdf):
    try:
        info = subprocess.run(["pdfinfo", pdf], capture_output=True, text=True, check=True, timeout=60).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    for line in info.splitlines():
        if line.startswith("Pages:"):
            return int(line.split()[1])
    return None


def add_bytes(tar, name, data):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o644
    tar.addfile(info, io.BytesIO(data))


def omit(name, size, result):
    kind = name.rsplit(".", 1)[-1]
    cap = OUTPUT_MAX[kind]
    result["omitted"].append({"path": name, "bytes": size, "cap": cap, "next": OVERSIZE_NEXT[kind]})
    sys.stderr.write(f"atex-run: {name} is {size} bytes, over its {cap}-byte cap; omitted\n  next: {OVERSIZE_NEXT[kind]}\n")


def add_file(tar, name, path, result):
    """Stream one artifact into the tar, refusing anything over its cap. Returns its sha256 or None."""
    size = os.path.getsize(path)
    if size > OUTPUT_MAX[name.rsplit(".", 1)[-1]]:
        omit(name, size, result)
        return None
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 16):
            digest.update(chunk)
        f.seek(0)
        info = tarfile.TarInfo(name)
        info.size = size
        info.mode = 0o644
        tar.addfile(info, f)
    return digest.hexdigest()


def tool(cmd, out_path, cwd=None, env=None):
    """Run one PDF tool with a timeout, stdout to out_path. Returns its exit code (124 on timeout, 127 if missing)."""
    try:
        with open(out_path, "wb") as out:
            return subprocess.run(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.DEVNULL,
                                  timeout=TOOL_TIMEOUT).returncode
    except subprocess.TimeoutExpired:
        return 124
    except OSError:
        return 127


def scratch(*parts):
    path = os.path.join(WORK, "atex-out", *parts)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return path


def run_checks(tar, built, cwd, main_tex, env, result, beamer=False):
    """Raw outputs for atex check; the host parses them. Tool failures leave an empty or missing file, never a failed build."""
    shutil.rmtree(os.path.join(WORK, "atex-out"), ignore_errors=True)
    for index, (name, _, pdf) in enumerate(built):
        outputs = [
            (f"check/{name}.pdfinfo.txt", ["pdfinfo", pdf]),
            (f"check/{name}.pdffonts.txt", ["pdffonts", pdf]),
            (f"check/{name}.bbox.html", ["pdftotext", "-q", "-bbox", pdf, "-"]),
        ]
        if beamer:
            outputs.append((f"check/{name}.text.txt", ["pdftotext", "-q", "-enc", "UTF-8", pdf, "-"]))
        if index == 0:  # the variants share their sources
            outputs.append((f"check/{name}.chktex.txt", ["chktex", "-q", "-I", "-f", CHKTEX_FORMAT, posixpath.basename(main_tex)]))
        for entry, cmd in outputs:
            path = scratch(entry)
            code = tool(cmd, path, cwd=cwd, env=env)
            # Older images print no mark; the host needs to know which lines to expect.
            result.setdefault("tools", []).append({"path": entry, "exitCode": code, **({"marked": True} if cmd[0] == "chktex" else {})})
            add_file(tar, entry, path, result)
        aux = os.path.join(cwd, f"{name}.aux")
        if os.path.isfile(aux):
            add_file(tar, f"aux/{name}.aux", aux, result)
        link_path = scratch("links", f"{name}.qpdf.json")
        link_entry = f"links/{name}.json"
        link_code = tool(["qpdf", "--warning-exit-0", "--json=2", pdf], link_path, env=env)
        if link_code == 0:
            try:
                if not os.path.isfile(link_path) or os.path.islink(link_path) or os.path.getsize(link_path) > OUTPUT_MAX["json"]:
                    link_code = 126
                else:
                    with open(link_path, encoding="utf-8") as source:
                        data = json.load(source)
                    spots = []
                    extracted = qpdf_links(data, spots)
                    mark_list_links(extracted["links"], spots, cwd, name)
                    with open(scratch(link_entry), "w", encoding="utf-8") as target:
                        json.dump(extracted, target, ensure_ascii=True, separators=(",", ":"))
            except (OSError, ValueError, TypeError):
                link_code = 126
        result.setdefault("tools", []).append({"path": link_entry, "exitCode": link_code})
        if link_code == 0:
            add_file(tar, link_entry, scratch(link_entry), result)


def reads_list(cwd, name):
    """Whether the last build of this job read a list of figures or tables; None when its recorder file does not tell."""
    try:
        with open(os.path.join(cwd, f"{name}.fls"), "rb") as f:
            data = f.read(OUTPUT_MAX["fls"] + 1)
    except OSError:
        return None
    inputs = [line for line in data.decode("utf-8", "replace").splitlines() if line.startswith("INPUT ")]
    if any(LIST_FILE.search(line) for line in inputs):
        return True
    return False if inputs and len(data) <= OUTPUT_MAX["fls"] else None


def synctex_file(cwd, name):
    """The SyncTeX file of the last build, or None. TeX closes it after the .aux file, so an older one is from another build."""
    path = os.path.join(cwd, f"{name}.synctex.gz")
    try:
        ok = os.path.isfile(path) and not os.path.islink(path) and os.stat(path).st_mtime_ns >= os.stat(os.path.join(cwd, f"{name}.aux")).st_mtime_ns
    except OSError:
        return None
    return path if ok else None


def synctex_boxes(path, wanted):
    """The horizontal boxes of the wanted pages: {page: [(left, top, right, bottom, file, files of the text in it)]}, in PDF
    points from the top left of the page; the file is None when SyncTeX does not name it. Raises ValueError for anything but SyncTeX version 1 at the usual magnification."""
    files, found, page, stack, boxes, inside = {}, {}, None, [], [], False
    outer = []  # a form can lie between two sheets or inside one
    last = ""  # with -synctex=9, "=" repeats the last written vertical coordinate of any record, also of the page before
    header = {"Magnification": 1000, "Unit": 1, "X Offset": 0, "Y Offset": 0}
    size = 0
    with gzip.open(path, "rb") as f:
        while raw := f.readline(1 << 16):
            size += len(raw)
            if size > SYNCTEX_MAX:
                raise ValueError("the SyncTeX file is too large")
            line = raw.decode("utf-8", "replace").rstrip("\n")
            kind = line[:1]
            if kind and kind in "{<":
                outer.append((page, stack, boxes, inside))
                page, stack, boxes, inside = int(line[1:]) if kind == "{" else None, [], [], True
                if page not in wanted:
                    page = None
            elif kind and kind in "}>":
                # LuaTeX writes a form as a sheet too, with the number of the next page at its start and of the last one at its end.
                if page is not None and line[1:] == str(page):
                    found.setdefault(page, []).extend(boxes)
                page, stack, boxes, inside = outer.pop()
            elif not inside:
                key, _, rest = line.partition(":")
                if key == "Input":
                    tag, _, file = rest.partition(":")
                    files[int(tag)] = file
                elif key in header:
                    header[key] = int(rest)
            elif kind and kind in "([xkg$hvrf":
                origin, at, *dims = line[1:].split(":")
                x, y = at.split(",")
                last = y = last if y == "=" else y
                if page is None:
                    continue
                if kind not in "([":
                    if stack and kind != "f":  # the number of a form is no file
                        stack[-1][6].add(int(origin.split(",")[0]))
                    continue
                x, y = int(x), int(y)
                width, height, depth = (int(v) for v in dims[0].split(","))
                stack.append((kind, x, y - height, x + width, y + depth, int(origin.split(",")[0]), set()))
            elif kind and kind in ")]" and page is not None:
                box = stack.pop()
                if kind == ")":
                    boxes.append(box[1:])
    if header["Magnification"] != 1000:
        raise ValueError("the document is magnified")
    scale = header["Unit"] * 72 / 72.27 / 65536
    dx, dy = header["X Offset"], header["Y Offset"]
    return {n: [((l + dx) * scale, (t + dy) * scale, (r + dx) * scale, (b + dy) * scale, files.get(tag), {files[x] for x in text if x in files})
                for l, t, r, b, tag, text in sheet] for n, sheet in found.items()}


def mark_list_links(links, spots, cwd, name):
    """Set "list" on the links of a list of figures or tables (issue #77): true, or null when the build does not show where the
    link is from. They have the same targets as the references in the text; only the file that TeX read tells them apart."""
    if reads_list(cwd, name) is False:
        return
    boxes = {}
    path = synctex_file(cwd, name)
    if path:
        try:
            boxes = synctex_boxes(path, {link["page"] for link in links})
        except (OSError, EOFError, ValueError, IndexError, zlib.error) as err:
            sys.stderr.write(f"atex-run: {name}.synctex.gz does not show which links are in a list of figures or tables ({type(err).__name__}: {err})\n"
                             "  next: run atex build --fresh once; it stays so for a document with \\mag or a SyncTeX file over 256 MiB\n")
    for link, spot in zip(links, spots):
        around = [b for b in boxes.get(link["page"], []) if spot and b[0] <= spot[0] <= b[2] and b[1] <= spot[1] <= b[3]]
        box = min(around, default=None, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
        if box and box[4] and LIST_FILE.search(box[4]):
            link["list"] = True
        # SyncTeX does not know about rotation, so a rotated link can lie in a box that is not its own, such as the one of the page.
        # A box of a line of text has records of the text in it, or is about as high as the link.
        elif not box or not box[4] or (not box[5] and box[3] - box[1] > 2 * spot[2]) or any(LIST_FILE.search(file) for file in box[5]):
            link["list"] = None


def qpdf_links(data, spots=None):
    """Extract named GoTo links and destination pages from qpdf JSON format 2. `spots` gets the middle and the height of each link, in points from the top left of its page, or None."""
    if not isinstance(data, dict) or not isinstance(data.get("pages"), list) or not isinstance(data.get("qpdf"), list) or len(data["qpdf"]) != 2:
        raise ValueError("not qpdf JSON format 2")
    objects = data["qpdf"][1]
    if not isinstance(objects, dict):
        raise ValueError("qpdf objects are missing")
    page_numbers = {}
    for page, item in enumerate(data["pages"], 1):
        if isinstance(item, dict) and isinstance(item.get("object"), str):
            page_numbers[item["object"]] = page

    def value(obj):
        if isinstance(obj, str) and re.fullmatch(r"[0-9]+ [0-9]+ R", obj):
            wrapper = objects.get("obj:" + obj)
            if not isinstance(wrapper, dict):
                return None
            return wrapper.get("value", wrapper.get("stream", {}).get("dict"))
        return obj

    def destination_page(dest):
        dest = value(dest)
        if isinstance(dest, dict):
            dest = dest.get("/D")
        if isinstance(dest, list) and dest and isinstance(dest[0], str):
            return page_numbers.get(dest[0])
        return None

    def text_name(raw):
        # TeX writes a label that is not ASCII as UTF-8 bytes. qpdf shows them in hexadecimal ("b:"), or as PDFDocEncoding text ("u:") when each byte has a character there and few are not ASCII.
        kind, text = (raw[:2], raw[2:]) if isinstance(raw, str) else ("", "")
        try:
            if kind == "b:":
                return bytes.fromhex(text).decode("utf-8")
            if kind == "u:":
                return bytes(PDFDOC.get(c, ord(c)) for c in text).decode("utf-8")
        except ValueError:
            pass
        return text if kind == "u:" else None

    def media_box(node):
        for _ in range(64):
            if not isinstance(node, dict):
                return None
            box = numbers(node.get("/MediaBox"))
            if box:
                return box
            node = value(node.get("/Parent"))
        return None

    def numbers(raw):
        raw = value(raw)
        raw = [value(x) for x in raw] if isinstance(raw, list) else []
        return [float(x) for x in raw] if len(raw) == 4 and all(type(x) in (int, float) for x in raw) else None

    dests = {}
    trailer_wrapper = objects.get("trailer")
    trailer = value(trailer_wrapper.get("value")) if isinstance(trailer_wrapper, dict) else None
    catalog = value(trailer.get("/Root")) if isinstance(trailer, dict) else None
    names = value(catalog.get("/Names")) if isinstance(catalog, dict) else None
    dest_tree = value(names.get("/Dests")) if isinstance(names, dict) else None
    pending = [dest_tree] if dest_tree is not None else []
    visited = set()
    while pending:
        raw_node = pending.pop()
        marker = raw_node if isinstance(raw_node, str) else None
        if marker is not None:
            if marker in visited:
                continue
            visited.add(marker)
        node = value(raw_node)
        if not isinstance(node, dict):
            continue
        pairs = value(node.get("/Names"))
        if isinstance(pairs, list):
            for offset in range(0, len(pairs) - 1, 2):
                key = text_name(pairs[offset])
                page = destination_page(pairs[offset + 1])
                if key is not None and page is not None:
                    dests[key] = page
        kids = value(node.get("/Kids"))
        if isinstance(kids, list):
            pending.extend(kids)
    legacy = value(catalog.get("/Dests")) if isinstance(catalog, dict) else None
    if isinstance(legacy, dict):
        for key, dest in legacy.items():
            page = destination_page(dest)
            if key.startswith("/") and page is not None:
                dests[key[1:]] = page

    links = []
    for page, item in enumerate(data["pages"], 1):
        page_dict = value(item.get("object")) if isinstance(item, dict) else None
        annotations = value(page_dict.get("/Annots")) if isinstance(page_dict, dict) else None
        if not isinstance(annotations, list):
            continue
        for annotation in annotations:
            annotation = value(annotation)
            if not isinstance(annotation, dict):
                continue
            if annotation.get("/Subtype") != "/Link":
                continue
            dest = annotation.get("/Dest")
            if dest is None:
                action = value(annotation.get("/A"))
                if isinstance(action, dict) and action.get("/S") == "/GoTo":
                    dest = action.get("/D")
            dest = value(dest)
            if isinstance(dest, dict):
                dest = dest.get("/D")
            key = text_name(dest)
            if key is None and isinstance(dest, str) and dest.startswith("/"):
                key = dest[1:]
            if key is not None:
                links.append({"page": page, "dest": key})
                if spots is not None:
                    rect, box = numbers(annotation.get("/Rect")), media_box(page_dict)
                    spots.append(((rect[0] + rect[2]) / 2 - min(box[0], box[2]), max(box[1], box[3]) - (rect[1] + rect[3]) / 2, abs(rect[3] - rect[1])) if rect and box else None)
    return {"links": links, "dests": dests}


def wrote_nav(cwd, name):
    """The recorder distinguishes this run's navigation from an older cached .nav."""
    path = os.path.join(cwd, f"{name}.fls")
    if not os.path.isfile(path):
        return False
    with open(path, "rb") as f:
        entries = f.read(OUTPUT_MAX["fls"] + 1)
    if len(entries) > OUTPUT_MAX["fls"]:
        return False
    relative = os.fsencode(f"{name}.nav")
    return any(line in (b"OUTPUT " + relative, b"OUTPUT ./" + relative, b"OUTPUT " + os.fsencode(os.path.join(cwd, f"{name}.nav")))
               for line in entries.splitlines())


def frame_ranges(nav, page_count):
    """Read the same ordered framepages records the host validates."""
    if page_count is None or not os.path.isfile(nav):
        return []
    with open(nav, "r", encoding="utf-8", errors="replace") as f:
        content = f.read(OUTPUT_MAX["nav"] + 1)
    if len(content) > OUTPUT_MAX["nav"]:
        return []
    ranges = []
    for match in re.finditer(r"^\\headcommand\s*\{\s*\\beamer@framepages\s*\{([0-9]{1,15})\}\s*\{([0-9]{1,15})\}\s*\}\s*$", content, re.M):
        first, last = map(int, match.groups())
        if not (1 <= first <= last <= page_count) or (ranges and first <= ranges[-1][1]):
            return []
        ranges.append((first, last))
    return ranges


def render_page(pdf, page, dpi, stem, env):
    return tool(["pdftoppm", "-png", "-singlefile", "-r", str(dpi), "-f", str(page), "-l", str(page), pdf, stem],
                os.devnull, env=env) == 0 and os.path.isfile(stem + ".png")


def run_render(tar, built, render, env, result, nav=None):
    name, _, pdf = built[0]
    folder = os.path.join(WORK, "atex-out", "render")
    shutil.rmtree(folder, ignore_errors=True)
    os.makedirs(folder)
    count = result["outputs"][0]["pages"]
    frames = frame_ranges(nav, count) if nav else []
    if "frames" in render:
        chosen = set(render["frames"])
        if not frames or max(chosen) > len(frames):
            return
        selected = [(first, last) for frame, (first, last) in enumerate(frames, 1) if frame in chosen]
        if sum(last - first + 1 for first, last in selected) > RENDER_PAGES_MAX:
            return
        wanted = [page for first, last in selected for page in range(first, last + 1)]
    else:
        wanted = range(render["first"], min(render["last"], count or 0) + 1)
    pngs = []
    for page in wanted:
        stem = os.path.join(folder, f"page-{page}")
        if not render_page(pdf, page, render["dpi"], stem, env):
            return
        pngs.append(stem + ".png")
    for page, path in zip(wanted, pngs):
        add_file(tar, f"render/{name}-{page}.png", path, result)
    if not render["sheet"] or (not pngs and "floatSheet" not in render):
        return
    sheet = os.path.join(folder, "sheet.png")
    if "floatSheet" in render:
        tiles = []
        for index, tile in enumerate(render["floatSheet"], 1):
            page = tile["page"]
            if count is None or page > count:
                return
            stem = os.path.join(folder, f"float-{index}")
            if not render_page(pdf, page, 60, stem, env):
                return
            # Avoid ImageMagick's @file and image-property expansion, including on images where @file is disabled.
            label = "Float: " + tile["label"].replace("\\", "\\\\").replace("%", "%%")
            tiles.extend(["-label", label, stem + ".png"])
        args = ["-font", "DejaVu-Sans", "-pointsize", "16", *tiles, "-tile", "4x", "-geometry", "360x+8+8"]
    elif frames:
        # One last overlay per frame, independent of individual page selection.
        if len(frames) > 200:
            return
        tiles = []
        for frame, (_, page) in enumerate(frames, 1):
            stem = os.path.join(folder, f"tile-{frame}")
            if not render_page(pdf, page, 60, stem, env):
                return
            tiles.extend(["-label", f"Frame {frame}", stem + ".png"])
        args = ["-font", "DejaVu-Sans", "-pointsize", "16", *tiles, "-tile", "4x", "-geometry", "360x+8+8"]
    else:
        args = [*pngs, "-tile", "4x", "-geometry", "600x+8+8"]
    code = tool(["montage", *args, "-background", "#dddddd", sheet], os.devnull, env=env)
    if code == 0 and os.path.isfile(sheet):
        add_file(tar, f"render/{name}-sheet.png", sheet, result)


def run_compare():
    result = {"v": 1, "status": "ok", "steps": [], "outputs": [], "omitted": []}
    texts = []
    for side in ("a", "b"):
        started = time.monotonic()
        path = scratch(f"compare/{side}.txt")
        code = tool(["pdftotext", "-q", "-enc", "UTF-8", os.path.join(WORK, "cmp", f"{side}.pdf"), "-"], path)
        result["steps"].append({"name": f"pdftotext:{side}", "exitCode": code, "seconds": round(time.monotonic() - started, 3), "upToDate": False})
        texts.append((f"compare/{side}.txt", path))
        if code != 0:
            result["status"] = "failed"
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT) as tar:
        if result["status"] == "ok":
            for entry, path in texts:
                if add_file(tar, entry, path, result) is None:
                    result["status"] = "failed"
        add_bytes(tar, "result.json", json.dumps(result, separators=(",", ":")).encode())
    return 0 if result["status"] == "ok" else 1


def run_pandoc():
    result = {"v": 1, "status": "ok", "steps": [], "outputs": [], "omitted": []}
    folder = os.path.join(WORK, "md")
    outputs = []
    for entry, args in (("pandoc/body.tex", ["-t", "latex", "--natbib", "--wrap=preserve"]), ("pandoc/ast.json", ["-t", "json"])):
        started = time.monotonic()
        path = scratch(entry)
        code = tool(["pandoc", "-f", "markdown", *args, "manuscript.md"], path, cwd=folder)
        result["steps"].append({"name": f"pandoc:{entry.rsplit('.', 1)[1]}", "exitCode": code, "seconds": round(time.monotonic() - started, 3), "upToDate": False})
        outputs.append((entry, path))
        if code != 0:
            result["status"] = "failed"
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT) as tar:
        if result["status"] == "ok":
            for entry, path in outputs:
                if add_file(tar, entry, path, result) is None:
                    result["status"] = "failed"
        add_bytes(tar, "result.json", json.dumps(result, separators=(",", ":")).encode())
    return 0 if result["status"] == "ok" else 1


def discard():
    """A refused input may have been half written: drop the cached sources so no partial snapshot is built later."""
    shutil.rmtree(SRC, ignore_errors=True)
    shutil.rmtree(EXT, ignore_errors=True)
    with contextlib.suppress(OSError):
        os.remove(MANIFEST)


def main():
    try:
        job = read_input()
    except InputError as err:
        discard()
        sys.stderr.write(f"atex-run: {err}\n  next: {err.next_step}\n")
        return 2
    except (tarfile.TarError, ValueError, OSError) as err:  # ValueError covers JSON and UTF-8 decoding
        discard()
        sys.stderr.write(f"atex-run: unreadable input ({type(err).__name__}: {err})\n  next: {PROTOCOL}\n")
        return 2
    if job.get("mode") == "compare":
        return run_compare()
    if job.get("mode") == "pandoc":
        return run_pandoc()
    main_tex = job["main"]
    engine = job.get("engine", "pdflatex")
    cwd = os.path.join(SRC, posixpath.dirname(main_tex))
    base = posixpath.basename(main_tex)[: -len(".tex")]
    with open(os.path.join(SRC, main_tex), encoding="utf-8", errors="replace") as f:
        preamble = f.read(1 << 20).split(r"\begin{document}", 1)[0]
        match = CLASS.search(re.sub(r"(?<!\\)%.*$", "", preamble, flags=re.M))
    variants = job.get("variants") or [{"name": None}]
    if any(v.get("beamerNotes") for v in variants) and (not match or match.group(1) != "beamer"):
        sys.stderr.write("atex-run: Beamer notes require the beamer document class\n  next: select a Beamer main file\n")
        return 2
    env = environment(job)
    result = {"v": 1, "status": "ok", "steps": [], "outputs": [], "omitted": []}
    built = []
    for variant in variants:
        name = f"{base}-{variant['name']}" if variant["name"] else base
        # -norc: no latexmkrc runs unless atex.toml opts in (latexmkrc = true).
        cmd = ["latexmk"] + ([] if job.get("latexmkrc") else ["-norc"])
        cmd += [ENGINES[engine], "-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-recorder", "-synctex=1", f"-jobname={name}"]
        if job.get("shellEscape") == "unrestricted":
            cmd.append("-shell-escape")
        if job.get("bibtex") is False:
            cmd.append("-bibtex-")
        options = variant.get("classOptions") or []
        pretex = f"\\PassOptionsToClass{{{','.join(options)}}}{{{match.group(1)}}}" if options and match else ""
        notes = variant.get("beamerNotes")
        if notes:
            option = "show only notes" if notes == "only" else "show notes on second screen=right"
            pretex += f"\\AddToHook{{class/beamer/after}}{{\\setbeameroption{{{option}}}}}"
        if pretex:
            cmd.append(f"-usepretex={pretex}")
        pdf = os.path.join(cwd, f"{name}.pdf")
        before = os.stat(pdf).st_mtime_ns if os.path.isfile(pdf) else None
        # An image before 2026.9 left no SyncTeX file, and latexmk sees no reason to run again. One forced run is enough: a
        # document or a latexmkrc can turn SyncTeX off.
        tried = os.path.join(cwd, f"{name}.atex-synctex")
        if synctex_file(cwd, name):
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tried)
        elif job.get("check") and before is not None and reads_list(cwd, name) is not False and not os.path.lexists(tried):
            os.close(os.open(tried, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
            cmd.append("-g")
        cmd.append(posixpath.basename(main_tex))
        started = time.monotonic()
        # latexmk's stdout goes to stderr: stdout carries only the result tar.
        code = subprocess.run(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=sys.stderr.fileno()).returncode
        after = os.stat(pdf).st_mtime_ns if os.path.isfile(pdf) else None
        step = "latexmk" if not variant["name"] else f"latexmk:{variant['name']}"
        result["steps"].append({"name": step, "exitCode": code, "seconds": round(time.monotonic() - started, 3),
                                "upToDate": code == 0 and before is not None and before == after})
        built.append((name, variant["name"] or "default", pdf))
        if code != 0 or after is None:
            result["status"] = "failed"
            break
    navs = {}
    if job.get("beamer"):
        for (name, _, _), variant in zip(built, variants):
            path = os.path.join(cwd, f"{name}.nav")
            if variant.get("beamerNotes") != "only" and os.path.isfile(path) and wrote_nav(cwd, name):
                navs[name] = path
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT) as tar:
        # The host takes every PDF or none: check every size before adding the first.
        if result["status"] == "ok" and any(os.path.getsize(pdf) > OUTPUT_MAX["pdf"] for _, _, pdf in built):
            result["status"] = "failed"
            for name, _, pdf in built:
                if os.path.getsize(pdf) > OUTPUT_MAX["pdf"]:
                    omit(f"out/{name}.pdf", os.path.getsize(pdf), result)
        if result["status"] == "ok":
            for name, variant, pdf in built:
                sha = add_file(tar, f"out/{name}.pdf", pdf, result)
                result["outputs"].append({"variant": variant, "path": f"out/{name}.pdf", "sha256": sha, "pages": pages(pdf)})
        if result["status"] == "ok" and job.get("check"):
            run_checks(tar, built, cwd, main_tex, env, result, job.get("beamer", False))
        if result["status"] == "ok" and job.get("render"):
            run_render(tar, built, job["render"], env, result, navs.get(built[0][0]))
        for name, path in navs.items():
            add_file(tar, f"nav/{name}.nav", path, result)
        if result["status"] == "ok" and job.get("bbl"):
            for name, _, _ in built:
                path = os.path.join(cwd, f"{name}.bbl")
                if os.path.isfile(path):
                    add_file(tar, f"bbl/{name}.bbl", path, result)
        for name, _, _ in built:
            for ext, folder in (("log", "log"), ("fls", "deps")):
                path = os.path.join(cwd, f"{name}.{ext}")
                if os.path.isfile(path):
                    add_file(tar, f"{folder}/{name}.{ext}", path, result)
        add_bytes(tar, "result.json", json.dumps(result, separators=(",", ":")).encode())
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
