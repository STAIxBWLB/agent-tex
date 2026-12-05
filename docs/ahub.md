# atex as an agent-hub exit gate

A writing task is done when the paper builds and no blocking finding remains. `atex check` answers that with its exit code, so a project can make it the check its writing tasks must pass. The hub needs no change and atex needs no hub.

## The check script

Save this as `scripts/check-paper.sh` in the paper's repository and make it executable. It takes the project folder as an optional argument.

```sh
#!/bin/sh
# Exit gate for a writing task: build the paper and run the atex checks.
# 0 no blocking finding, 1 a blocking finding or a failed build, 2 usage or config error,
# 3 no container runtime or image, 75 another build of this project is running.
cd "${1:-.}" && exec atex check --json
```

The findings are printed as JSON on standard output (`findings`, each with `code`, `severity`, `file`, `line` or `page`, and `message`). Which codes block is set in the project's `atex.toml` under `[check]`.

## Using it in a task

- The planner names the script as the task's proof when proposing it: `proof: ["scripts/check-paper.sh"]`, and a step whose `verify` is `scripts/check-paper.sh exits 0`.
- The owner runs the script before `hub_task_done` and states its exit code in the done note. On exit 1, fix the blocking findings first: they name the file and line.
- The reviewer runs the script on the reviewed head, then looks at the pages (`atex render`, or the `atex_render` tool) before `hub_review`.
- Exit 3 and exit 75 say nothing about the document. Report 3 as a missing environment (`atex env check` names what is missing; never install TeX on the host) and wait out 75 instead of starting a second build.
