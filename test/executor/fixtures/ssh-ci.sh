#!/usr/bin/env bash
set -euo pipefail
tmp="$(mktemp -d)"
server=""
cleanup() {
  if [[ -n "$server" ]]; then docker rm -f "$server" >/dev/null; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

ssh-keygen -q -t ed25519 -N '' -f "$tmp/key"
docker build -t atex-ssh-test -f test/executor/fixtures/ssh.Dockerfile test/executor/fixtures
server="$(docker run -d --rm -p 127.0.0.1::22 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$tmp/key.pub:/run/atex_key.pub:ro" atex-ssh-test)"
address="$(docker port "$server" 22/tcp)"
mkdir -p ~/.ssh
chmod 700 ~/.ssh
# This is the host key of the disposable server created above.
printf '[%s]:%s %s\n' "${address%:*}" "${address##*:}" \
  "$(docker exec "$server" cat /etc/ssh/ssh_host_ed25519_key.pub)" >"$tmp/known_hosts"
cat >>~/.ssh/config <<CONFIG

Host atex-test-ssh
    HostName ${address%:*}
    Port ${address##*:}
    User root
    IdentityFile $tmp/key
    IdentitiesOnly yes
    UserKnownHostsFile $tmp/known_hosts
    HostKeyAlgorithms ssh-ed25519
    StrictHostKeyChecking yes
CONFIG
ATEX_EXECUTOR_TEST_SSH=atex-test-ssh ATEX_EXECUTOR_TEST_IMAGE=atex bun test test/executor/live.test.ts
