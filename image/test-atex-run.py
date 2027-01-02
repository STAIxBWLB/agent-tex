#!/usr/bin/env python3
"""Input refusals of atex-run, checked on the host: every case fails before latexmk runs, so no TeX is needed.

Usage: python3 image/test-atex-run.py
"""
import contextlib
import gzip
import importlib.util
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("atex_run", os.path.join(os.path.dirname(os.path.abspath(__file__)), "atex-run.py"))
atex_run = importlib.util.module_from_spec(spec)
spec.loader.exec_module(atex_run)

JOB = b'{"v": 1, "main": "a.tex"}'


def tar(*entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as t:
        for name, data, kind in entries:
            info = tarfile.TarInfo(name)
            if kind == "link":
                info.type, info.linkname = tarfile.SYMTYPE, "/etc/passwd"
            else:
                info.size = len(data)
            t.addfile(info, io.BytesIO(data) if kind != "link" else None)
    return buf.getvalue()


def use(work):
    atex_run.WORK = work
    atex_run.SRC, atex_run.EXT, atex_run.MANIFEST = (os.path.join(work, n) for n in ("src", "ext", "sources.json"))


def run(payload):
    with tempfile.TemporaryDirectory() as work:
        return run_in(work, payload)


def run_in(work, payload):
    use(work)
    stdin, err = sys.stdin, io.StringIO()
    sys.stdin = io.TextIOWrapper(io.BytesIO(payload))
    try:
        with contextlib.redirect_stderr(err):
            code = atex_run.main()
    finally:
        sys.stdin = stdin
    return code, err.getvalue()


CASES = {
    "garbage instead of a tar": (b"not a tar stream" * 64, "unreadable input"),
    "malformed job JSON": (tar((".atex/job.json", b"{v:", "file"), ("src/a.tex", b"x", "file")), "unreadable input"),
    "entry outside src/": (tar((".atex/job.json", JOB, "file"), ("etc/a.tex", b"x", "file")), "outside src/"),
    "path escape": (tar((".atex/job.json", JOB, "file"), ("src/../../a.tex", b"x", "file")), "outside src/"),
    "ext without a plain name": (tar((".atex/job.json", JOB, "file"), ("ext/$x/a.sty", b"x", "file")), "outside src/"),
    "source before the job": (tar(("src/a.tex", b"x", "file"), (".atex/job.json", JOB, "file")), "must start with .atex/job.json"),
    "symlink": (tar((".atex/job.json", JOB, "file"), ("src/a.tex", b"", "link")), "not a regular file"),
    "no job": (tar(("src/a.tex", b"x", "file")), ".atex/job.json"),
    "unknown job field": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "steps": []}', "file"), ("src/a.tex", b"x", "file")), "does not support: steps"),
    "variant with an unsafe option": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "variants": [{"name": "h", "classOptions": ["}\\\\x"]}]}', "file"), ("src/a.tex", b"x", "file")), "job.variants"),
    "duplicate variant": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "variants": [{"name": "h"}, {"name": "h"}]}', "file"), ("src/a.tex", b"x", "file")), "job.variants"),
    "fresh of the wrong type": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "fresh": "yes"}', "file"), ("src/a.tex", b"x", "file")), "job.fresh"),
    "main not in snapshot": (tar((".atex/job.json", JOB, "file"),), "not in the snapshot"),
    "engine of the wrong type": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "engine": ["pdflatex"]}', "file"), ("src/a.tex", b"x", "file")), "job.engine"),
    "shellEscape of the wrong type": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "shellEscape": {}}', "file"), ("src/a.tex", b"x", "file")), "job.shellEscape"),
    "bad engine": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "engine": "tectonic"}', "file"), ("src/a.tex", b"x", "file")), "job.engine"),
    "bbl of the wrong type": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "bbl": "yes"}', "file"), ("src/a.tex", b"x", "file")), "job.bbl"),
    "bibtex of the wrong type": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "bibtex": 0}', "file"), ("src/a.tex", b"x", "file")), "job.bibtex"),
    "check of the wrong type": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "check": 1}', "file"), ("src/a.tex", b"x", "file")), "job.check"),
    "render over the page cap": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "render": {"first": 1, "last": 21, "dpi": 110, "sheet": false}}', "file"), ("src/a.tex", b"x", "file")), "job.render"),
    "render duplicate Beamer frames": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "beamer": true, "render": {"first": 1, "last": 3, "dpi": 110, "sheet": false, "frames": [1, 1]}}', "file"), ("src/a.tex", b"x", "file")), "distinct positive Beamer frame numbers"),
    "render frames without Beamer capability": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "render": {"first": 1, "last": 3, "dpi": 110, "sheet": false, "frames": [2]}}', "file"), ("src/a.tex", b"x", "file")), "distinct positive Beamer frame numbers"),
    "invalid Beamer notes mode": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "beamer": true, "variants": [{"name": "x", "beamerNotes": "bad"}]}', "file"), ("src/a.tex", b"x", "file")), "invalid Beamer notes mode"),
    "render dpi out of range": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "render": {"first": 1, "last": 1, "dpi": 2000, "sheet": false}}', "file"), ("src/a.tex", b"x", "file")), "job.render"),
    "render with extra keys": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "render": {"first": 1, "last": 1, "dpi": 110, "sheet": false, "out": "/"}}', "file"), ("src/a.tex", b"x", "file")), "job.render"),
    "float sheet with sheet disabled": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "render": {"first": 1, "last": 1, "dpi": 110, "sheet": false, "floatSheet": [{"page": 1, "label": "Figure 1"}]}}', "file"), ("src/a.tex", b"x", "file")), "job.render.floatSheet"),
    "float sheet with invalid tile": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "render": {"first": 1, "last": 1, "dpi": 110, "sheet": true, "floatSheet": [{"page": 0, "label": "Figure 1"}]}}', "file"), ("src/a.tex", b"x", "file")), "job.render.floatSheet"),
    "float sheet with control label": (tar((".atex/job.json", b'{"v": 1, "main": "a.tex", "render": {"first": 1, "last": 1, "dpi": 110, "sheet": true, "floatSheet": [{"page": 1, "label": "bad\\nlabel"}]}}', "file"), ("src/a.tex", b"x", "file")), "job.render.floatSheet"),
    "unknown mode": (tar((".atex/job.json", b'{"v": 1, "mode": "shell"}', "file"),), "job.mode"),
    "compare with build fields": (tar((".atex/job.json", b'{"v": 1, "mode": "compare", "main": "a.tex"}', "file"),), "job.mode"),
    "compare with sources": (tar((".atex/job.json", b'{"v": 1, "mode": "compare"}', "file"), ("src/a.tex", b"x", "file")), "does not belong"),
    "compare input in a build": (tar((".atex/job.json", JOB, "file"), ("cmp/a.pdf", b"x", "file")), "does not belong"),
    "compare missing a side": (tar((".atex/job.json", b'{"v": 1, "mode": "compare"}', "file"), ("cmp/a.pdf", b"x", "file")), "cmp/a.pdf and cmp/b.pdf"),
    "compare input elsewhere": (tar((".atex/job.json", b'{"v": 1, "mode": "compare"}', "file"), ("cmp/c.pdf", b"x", "file")), "outside src/"),
    "pandoc with sources": (tar((".atex/job.json", b'{"v": 1, "mode": "pandoc"}', "file"), ("src/a.tex", b"x", "file")), "does not belong"),
    "pandoc input in a build": (tar((".atex/job.json", JOB, "file"), ("md/manuscript.md", b"x", "file")), "does not belong"),
    "pandoc input in a compare": (tar((".atex/job.json", b'{"v": 1, "mode": "compare"}', "file"), ("md/manuscript.md", b"x", "file")), "does not belong"),
    "pandoc without the manuscript": (tar((".atex/job.json", b'{"v": 1, "mode": "pandoc"}', "file"),), "md/manuscript.md"),
}


def sync_ok():
    """T2 (#3): a source missing from the next snapshot leaves the volume; intermediates stay; fresh empties src/."""
    with tempfile.TemporaryDirectory() as work:
        use(work)
        atex_run.read_input(io.BytesIO(tar((".atex/job.json", JOB, "file"), ("src/a.tex", b"x", "file"), ("src/old.tex", b"o", "file"))))
        open(os.path.join(work, "src", "a.aux"), "w").close()
        atex_run.read_input(io.BytesIO(tar((".atex/job.json", JOB, "file"), ("src/a.tex", b"x", "file"))))
        kept = sorted(os.listdir(os.path.join(work, "src")))
        fresh = b'{"v": 1, "main": "a.tex", "fresh": true}'
        atex_run.read_input(io.BytesIO(tar((".atex/job.json", fresh, "file"), ("src/a.tex", b"x", "file"))))
        after = sorted(os.listdir(os.path.join(work, "src")))
        # main must be in this snapshot: a copy left by the previous build does not count, and the refusal discards the cache.
        stale = b'{"v": 1, "main": "a.tex"}'
        try:
            atex_run.read_input(io.BytesIO(tar((".atex/job.json", stale, "file"), ("src/b.tex", b"x", "file"))))
            refused = False
        except atex_run.InputError:
            refused = True
    with tempfile.TemporaryDirectory() as work:
        use(work)
        code, _ = run_in(work, tar((".atex/job.json", JOB, "file"), ("src/a.tex", b"x", "file"), ("src/../x", b"x", "file")))
        clean = code == 2 and not os.path.exists(os.path.join(work, "src")) and not os.path.exists(os.path.join(work, "sources.json"))
    ok = kept == ["a.aux", "a.tex"] and after == ["a.tex"] and refused and clean
    print(f"{'ok  ' if ok else 'FAIL'} sync, fresh, stale main and discard" + ("" if ok else f": {kept} then {after}, refused={refused}, clean={clean}"))
    return ok


def beamer_sheet_ok():
    """Feed overlay ranges to the runner and verify the montage's actual input labels."""
    with tempfile.TemporaryDirectory() as work:
        use(work)
        nav = os.path.join(work, "deck.nav")
        with open(nav, "w") as f:
            f.write(r"\headcommand {\beamer@framepages {1}{2}}" + "\n" + r"\headcommand {\beamer@framepages {3}{3}}" + "\n")
        calls = []

        def fake_tool(cmd, *_args, **_kwargs):
            calls.append(cmd)
            target = cmd[-1] + ".png" if cmd[0] == "pdftoppm" else cmd[-1]
            with open(target, "wb") as f:
                f.write(b"PNG")
            return 0

        output = io.BytesIO()
        with patch.object(atex_run, "tool", fake_tool), tarfile.open(fileobj=output, mode="w") as archive:
            atex_run.run_render(archive, [("deck", "slides", "deck.pdf")],
                                {"first": 1, "last": 3, "dpi": 200, "sheet": True, "frames": [2]},
                                {}, {"outputs": [{"pages": 3}], "omitted": []}, nav)
        output.seek(0)
        with tarfile.open(fileobj=output) as archive:
            names = archive.getnames()
        montage = calls[-1]
        labels = [montage[i + 1] for i, arg in enumerate(montage) if arg == "-label"]
        raster_pages = [cmd[cmd.index("-f") + 1] for cmd in calls[:-1]]
    ok = labels == ["Frame 1", "Frame 2"] and raster_pages == ["3", "2", "3"] and names == [
        "render/deck-3.png", "render/deck-sheet.png"]
    print(f"{'ok  ' if ok else 'FAIL'} Beamer sheet labels and selected overlay pages")
    return ok


def qpdf_links_ok():
    """Exercise named destinations and annotation targets against the qpdf JSON shape."""
    korean = "b:" + "fig:둘 (2)".encode().hex()  # a label that is not ASCII, as hyperref's destlabel writes it
    data = {
        "pages": [{"object": "4 0 R"}, {"object": "5 0 R"}],
        "qpdf": [{"jsonversion": 2}, {
            "obj:1 0 R": {"value": {"/Type": "/Catalog", "/Names": "6 0 R"}},
            "obj:2 0 R": {"value": {"/D": ["5 0 R", "/Fit"]}},
            "obj:3 0 R": {"value": {"/S": "/GoTo", "/D": "u:target"}},
            "obj:4 0 R": {"value": {"/Annots": "11 0 R", "/Parent": "12 0 R"}},
            "obj:5 0 R": {"value": {}},
            "obj:6 0 R": {"value": {"/Dests": "9 0 R"}},
            "obj:7 0 R": {"value": {"/Subtype": "/Link", "/Dest": "u:target", "/Rect": [30, 700, 50, 712]}},
            "obj:12 0 R": {"value": {"/MediaBox": [10, 0, 610, 800]}},
            "obj:8 0 R": {"value": {"/Subtype": "/Text", "/A": "3 0 R"}},
            "obj:9 0 R": {"value": {"/Names": "10 0 R", "/Kids": ["9 0 R"]}},
            "obj:10 0 R": {"value": ["u:target", "2 0 R", korean, "2 0 R", "b:ff00", "2 0 R", "u:fig:overview-ë‚Ÿ", "2 0 R", "u:é", "2 0 R", "u:fig:aÃ�", "2 0 R"]},
            "obj:11 0 R": {"value": ["7 0 R", "8 0 R", {"/Subtype": "/Link", "/A": {"/S": "/GoTo", "/D": korean}}]},
            "trailer": {"value": {"/Root": "1 0 R"}},
        }],
    }
    expected = {"links": [{"page": 1, "dest": "target"}, {"page": 1, "dest": "fig:둘 (2)"}], "dests": {"target": 2, "fig:둘 (2)": 2, "fig:overview-둘": 2, "é": 2, "fig:aß": 2}}
    with tempfile.TemporaryDirectory() as work:
        use(work)
        result = {"omitted": []}
        archive_out = io.BytesIO()
        with open(os.path.join(work, "paper.fls"), "w") as recorder:
            recorder.write("INPUT paper.tex\n")

        def fake_tool(cmd, path, **_kwargs):
            # Like tool(), opening stdout requires its parent directory to exist before qpdf starts.
            with open(path, "w", encoding="utf-8") as output:
                if cmd[0] == "qpdf":
                    json.dump(data, output)
            return 0

        with patch.object(atex_run, "tool", fake_tool), tarfile.open(fileobj=archive_out, mode="w") as archive:
            atex_run.run_checks(archive, [("paper", "default", "paper.pdf")], work, "paper.tex", {}, result)
        archive_out.seek(0)
        with tarfile.open(fileobj=archive_out) as archive:
            got = json.load(archive.extractfile("links/paper.json"))
    spots = []
    atex_run.qpdf_links(data, spots)
    ok = got == expected and spots == [(30, 94, 12), None] and {"path": "links/paper.json", "exitCode": 0} in result["tools"] \
        and [tool["path"] for tool in result["tools"] if "marked" in tool] == ["check/paper.chktex.txt"]
    print(f"{'ok  ' if ok else 'FAIL'} qpdf named destinations and GoTo annotations" + ("" if ok else f": {got!r}"))
    return ok


def list_links_ok():
    """Tell the links of a list of figures from references by the file of the text around them (issue #77)."""
    def box(tag, x, y, width, height, *text):  # in points, as SyncTeX writes a line: origin at the left end of the baseline
        sp = [round(v * 65536 * 72.27 / 72) for v in (x, y, width, height)]
        return [f"({tag},1:{sp[0]},{sp[1]}:{sp[2]},{sp[3]},0", *(f"x{t},1:{sp[0]},{sp[1]}" for t in text), ")"]
    inputs = ["SyncTeX Version:1", "Input:1:/work/src/./p.tex", "Input:2:/work/src/./p.lof", "Input:3:/work/src/./p.F1", "Magnification:1000", "Unit:1", "X Offset:0", "Y Offset:0", "Content:"]
    lines = [*inputs, "{1", "[1,1:0,0:0,0,0", *box(1, 0, 700, 600, 700), *box(2, 100, 110, 200, 10, 2, 1), *box(3, 100, 130, 200, 10, 3), *box(1, 100, 150, 200, 10, 1),
             *box(1, 100, 170, 20, 10), *box(1, 100, 190, 200, 10, 1, 2), *box(9, 100, 210, 200, 10, 1), "]", "}1", "{2", *box(1, 100, 110, 200, 10, 1), "}2"]
    # The middle of each link and its height: two lists, a line of text, a box of one word, a line from both, a line from no known file, the page alone, no place, and page 2.
    spots = [(150, 105, 10), (150, 125, 10), (150, 145, 10), (110, 165, 10), (150, 185, 10), (150, 205, 10), (400, 400, 10), None, (150, 105, 10)]
    pages = [1] * 8 + [2]
    unknown = [None] * 9
    marked = [True, True, "ref", "ref", None, None, None, None, "ref"]
    # As with -synctex=9: a vertical coordinate like the last one is "=", here also in the first box of page 3, after the skipped page 2.
    # A form before page 3 has the last coordinate, and the sheets before page 3 and in page 1 that end with another number are forms as LuaTeX writes them.
    short, last = [], None
    for line in lines[:20] + ["{3", *box(2, 140, 107, 20, 5, 2), "}0"] + lines[20:-5] + ["{2", *box(1, 100, 90, 200, 10, 1), "}2", "{3", *box(2, 140, 107, 20, 5, 2), "}2", "<7", *box(1, 100, 110, 200, 10), ">", "{3", *box(1, 100, 110, 200, 10, 1), "}3"]:
        parts = line.split(":")
        if line[0] in "([x":
            x, y = parts[1].split(",")
            parts[1] = f"{x},=" if y == last else parts[1]
            last = y
        short.append(":".join(parts))
    assert ",=" in short[-4], short
    cases = {
        "marked": (lines, "INPUT p.lof", 1, marked),
        "repeated coordinates": (short, "INPUT p.lof", 1, marked),
        "no list": (lines, "INPUT p.tex\nINPUT p.ptc", 1, ["ref"] * 9),
        "a list only written": (lines, "INPUT p.tex\nOUTPUT p.lof", 1, ["ref"] * 9),
        "no recorder file": (lines, None, 1, marked),
        "an empty recorder file": (lines, "", 1, marked),
        "a recorder file over the limit": (lines, "INPUT p.tex\n" * 20, 1, marked),
        "older than the .aux file": (lines, "INPUT ./p.lof", -1, unknown),
        "no file": (None, "INPUT p.lof", 1, unknown),
        "cut off": (lines[:12] + ["(1,1:x"], "INPUT p.lof", 1, unknown),
        "magnified": ([line.replace(":1000", ":1200") for line in lines], "INPUT p.lof", 1, unknown),
    }
    ok = True
    for label, (content, fls, age, want) in cases.items():
        with tempfile.TemporaryDirectory() as work:
            for name, text in (("p.fls", fls), ("p.aux", "")):
                if text is None:
                    continue
                with open(os.path.join(work, name), "w") as f:
                    f.write(text)
            if content is not None:
                with gzip.open(os.path.join(work, "p.synctex.gz"), "wt") as f:
                    f.write("\n".join(content) + "\n")
                os.utime(os.path.join(work, "p.synctex.gz"), (1000 + age, 1000 + age))
            os.utime(os.path.join(work, "p.aux"), (1000, 1000))
            links = [{"page": page, "dest": "figure.1"} for page in (pages[:-1] + [3] if content is short else pages)]
            with contextlib.redirect_stderr(io.StringIO()), patch.dict(atex_run.OUTPUT_MAX, {"fls": 100}):
                atex_run.mark_list_links(links, spots, work, "p")
            got = [link.get("list", "ref") for link in links]
        if got != want:
            ok = False
            print(f"FAIL list links, {label}: {got!r}")
    if ok:
        print("ok   links of a list of figures, by the file of the text around them")
    return ok


def forced_run_ok():
    """An old cache without a SyncTeX file gets one forced latexmk run, unless its recorder file rules out a list (issue #77)."""
    job = {"v": 1, "main": "a.tex", "check": True}
    cases = {
        "a list": (job, "INPUT a.lof", True, [True, False]),
        "a list and a latexmkrc": ({**job, "latexmkrc": True}, "INPUT a.lof", True, [True, False]),
        "no recorder file": (job, None, True, [True, False]),
        "no list": (job, "INPUT a.tex", True, [False, False]),
        "no check": ({**job, "check": False}, "INPUT a.lof", True, [False, False]),
        "no PDF yet": (job, "INPUT a.lof", False, [False, False]),
    }
    ok = True
    for label, (wanted, fls, pdf, want) in cases.items():
        with tempfile.TemporaryDirectory() as work:
            use(work)
            os.makedirs(atex_run.SRC)
            for name, text in (("a.fls", fls), ("a.pdf", "%PDF" if pdf else None)):
                if text is not None:
                    with open(os.path.join(atex_run.SRC, name), "w") as f:
                        f.write(text)
            got = []

            def latexmk(cmd, **_kwargs):
                got.append("-g" in cmd)
                return subprocess.CompletedProcess(cmd, 1)  # the run itself is not the subject

            for _ in want:
                out = io.TextIOWrapper(io.BytesIO())
                with patch.object(atex_run.subprocess, "run", latexmk), patch.object(sys, "stdout", out), patch.object(sys, "stderr", sys.__stderr__):
                    stdin = sys.stdin
                    sys.stdin = io.TextIOWrapper(io.BytesIO(tar((".atex/job.json", json.dumps(wanted).encode(), "file"), ("src/a.tex", b"x", "file"))))
                    try:
                        atex_run.main()
                    finally:
                        sys.stdin = stdin
        if got != want:
            ok = False
            print(f"FAIL forced run, {label}: {got!r}")
    if ok:
        print("ok   one forced run in an old cache")
    return ok


def float_sheet_ok():
    """Check that each float page is rendered and its supplied label reaches montage."""
    with tempfile.TemporaryDirectory() as work:
        use(work)
        calls = []

        def fake_tool(cmd, *_args, **_kwargs):
            calls.append(cmd)
            target = cmd[-1] + ".png" if cmd[0] == "pdftoppm" else cmd[-1]
            with open(target, "wb") as f:
                f.write(b"PNG")
            return 0

        output = io.BytesIO()
        render = {"first": 1, "last": 2, "dpi": 200, "sheet": True,
                  "floatSheet": [{"page": 2, "label": "Figure 100% @literal, tab:overview"}]}
        with patch.object(atex_run, "tool", fake_tool), tarfile.open(fileobj=output, mode="w") as archive:
            atex_run.run_render(archive, [("paper", "default", "paper.pdf")], render, {},
                                {"outputs": [{"pages": 2}], "omitted": []})
        montage = calls[-1]
        labels = [montage[i + 1] for i, arg in enumerate(montage) if arg == "-label"]
        sheet_pages = [cmd[cmd.index("-f") + 1] for cmd in calls if cmd[0] == "pdftoppm"]
        label_arg = labels[0] if labels else ""
    ok = label_arg == "Float: Figure 100%% @literal, tab:overview" and sheet_pages == ["1", "2", "2"]
    print(f"{'ok  ' if ok else 'FAIL'} float sheet uses literal labelled page tiles" + ("" if ok else f": label={label_arg!r}, pages={sheet_pages!r}"))
    return ok


def main():
    failures = 0
    for label, (payload, expected) in CASES.items():
        code, err = run(payload)
        ok = code == 2 and expected in err and "next: " in err and "Traceback" not in err
        failures += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {label}" + ("" if ok else f": exit {code}, stderr {err!r}"))
    failures += not sync_ok()
    failures += not beamer_sheet_ok()
    failures += not qpdf_links_ok()
    failures += not list_links_ok()
    failures += not forced_run_ok()
    failures += not float_sheet_ok()
    atex_run.INPUT_ENTRIES_MAX = 2
    code, err = run(tar((".atex/job.json", JOB, "file"), ("src/a.tex", b"x", "file"), ("src/b.tex", b"x", "file")))
    ok = code == 2 and "exceeds" in err and "next: " in err
    failures += not ok
    print(f"{'ok  ' if ok else 'FAIL'} entry cap" + ("" if ok else f": exit {code}, stderr {err!r}"))
    atex_run.INPUT_ENTRIES_MAX, atex_run.INPUT_BYTES_MAX, atex_run.HEADER_ROOM = 10_000, 0, 0
    code, err = run(b"\0" * 4096)  # the raw budget refuses before tarfile parses a header
    ok = code == 2 and "input stream exceeds" in err and "next: " in err
    failures += not ok
    print(f"{'ok  ' if ok else 'FAIL'} raw stream budget" + ("" if ok else f": exit {code}, stderr {err!r}"))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
