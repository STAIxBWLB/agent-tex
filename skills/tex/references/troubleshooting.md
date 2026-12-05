# Exit codes 2, 3 and 75

Every error prints what failed and a `next` line. Follow the `next` line first.

## 2: usage or config

- An unknown flag or a malformed value: run `atex help <command>` and fix the call.
- `atex.toml` refused: the message names the key; fix that key.
- Never add a key to silence an error.

## 3: environment

- `atex env check --json` names what is missing: the container runtime, the runtime not running, or the pinned image.
- Missing image: tell the person; `atex env pull` pulls it when they agree.
- Missing or stopped runtime: tell the person. Never install a runtime, and never install TeX on the host as a fallback.
- Remote executor: `atex executor check NAME`.
- "the image refused the build input": the pinned image and this atex release do not match; report `atex --version` and `atex env check`.
- Exit 137 or a killed container: the memory limit in the user config's `[limits]` is too low; tell the person.

## 75: another build is running

- Another atex build of the same project holds the lock. Wait for it to finish, then run the command once more. Never retry in a loop.
