#!/bin/bash
# Devsy end to end: a real `devsy workspace up` whose dev container joins the
# holder's namespace. Devsy secrets deliver the placeholder and the CA; the
# container's onSecretsChangedCommand applies them; git then goes through the
# sidecar, driven over Devsy's own SSH tunnel.
# Usage: devsy.sh <devsy binary> [workdir]
# Isolated: its own DEVSY_HOME, file secrets backend, no SSH config changes,
# no credential or agent forwarding from the host.
source "$(dirname "$0")/lib.sh"
DEVSY_BIN=$(readlink -f "$1")
prepare "${2:-$(mktemp -d)}"
H=$(mktemp -d /tmp/shsd-XXXX)   # short: Devsy puts sockets under DEVSY_HOME
E=(env -i PATH="$PATH" HOME="$HOME" USER="$USER" DEVSY_HOME="$H" DEVSY_UI=true LC_ALL=C
  DEVSY_SECRETS_BACKEND=file DEVSY_SECRETS_PASSPHRASE=spike-passphrase)
devsy() { "${E[@]}" "$DEVSY_BIN" "$@"; }
devsy_cleanup() {
  devsy workspace delete shside --force --ignore-not-found --log-level error >/dev/null 2>&1 || true
  rm -rf "$H"
  cleanup
}
trap devsy_cleanup EXIT

start_stack
cp -r "$HERE/workspace" "$WORK/workspace"
echo "== Devsy $(devsy --version)"
devsy provider add docker --log-level error >/dev/null 2>&1
for option in SSH_INJECT_GIT_CREDENTIALS SSH_INJECT_GITHUB_CREDENTIALS SSH_INJECT_DOCKER_CREDENTIALS GIT_SSH_SIGNATURE_FORWARDING; do
  devsy context set -o "$option=false" --log-level error
done
printf '%s\n' "$GITHUB_PLACEHOLDER" | devsy secret set SH_GITHUB_IBM_COM_TOKEN --stdin --log-level error
devsy secret set SH_CA --stdin --log-level error <"$WORK/sh-ca.crt"

echo "== workspace up"
devsy workspace up "$WORK/workspace" --id shside --ide none --ide-launch skip --ssh-config "$WORK/ssh_config" \
  --secret SH_GITHUB_IBM_COM_TOKEN,type=mount,target=GITHUB_IBM_COM_TOKEN \
  --secret SH_CA,type=mount,target=SILICON_HARBOR_CA \
  --log-level error >"$WORK/up.log" 2>&1 && echo "PASS  workspace up" || { echo "FAIL  workspace up"; tail -20 "$WORK/up.log"; exit 1; }

HOLDER=$(docker inspect -f '{{.Id}}' shspike-pod)
for c in $(docker ps -q); do
  if [ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$c")" = "container:$HOLDER" ] && [ "$c" != "$(docker inspect -f '{{.Id}}' shspike-envoy | cut -c1-12)" ]; then
    echo "PASS  dev container $(docker inspect -f '{{.Name}}' "$c") joined the holder's namespace"
  fi
done
echo "setup history: $(devsy workspace logs shside --source setup --run latest --log-level error 2>&1 | grep -o 'onSecretsChangedCommand[^"]*' | head -1)"

in_ws() { devsy workspace ssh shside --agent-forwarding=false --command "$1" --log-level error; }
FAILS=0
check() { if out=$(in_ws "$2" 2>&1); then echo "PASS  $1"; else echo "FAIL  $1"; FAILS=$((FAILS + 1)); fi; [ -z "$out" ] || printf '%s\n' "$out" | sed 's/^/      /' | tail -3; }
refuse() { if out=$(in_ws "$2" 2>&1); then echo "FAIL  $1"; FAILS=$((FAILS + 1)); else echo "PASS  $1"; fi; [ -z "$out" ] || printf '%s\n' "$out" | sed 's/^/      /' | tail -2; }

echo "== In the workspace, over Devsy's tunnel"
check "the hook wrote ~/.netrc with the placeholder" "grep -c sh-placeholder-github ~/.netrc"
check "CA trusted by the system store" "ls /etc/ssl/certs | grep -i silicon"
check "git clone from github.ibm.com through the sidecar" "rm -rf /tmp/demo && git clone -q https://github.ibm.com/org/demo.git /tmp/demo && cat /tmp/demo/README"
check "git push" "cd /tmp/demo && git -c user.name=dev -c user.email=dev@example.invalid commit -q --allow-empty -m devsy && git push -q origin HEAD"
check "no git credential helper from Devsy" "test -z \"\$(git config --get-all credential.helper)\""
refuse "no real token in the workspace" "grep -rlas spike''Real / --exclude-dir=proc --exclude-dir=sys; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -a spike''Real"

echo "== Stop and start the workspace (holder and sidecar keep running)"
devsy workspace stop shside --log-level error >/dev/null 2>&1 && echo "stopped"
devsy workspace up shside --ide none --ide-launch skip --ssh-config "$WORK/ssh_config" \
  --secret SH_GITHUB_IBM_COM_TOKEN,type=mount,target=GITHUB_IBM_COM_TOKEN \
  --secret SH_CA,type=mount,target=SILICON_HARBOR_CA --log-level error >>"$WORK/up.log" 2>&1 && echo "PASS  workspace up again" || { echo "FAIL  workspace up again"; tail -20 "$WORK/up.log"; }
check "git ls-remote after the restart" "git ls-remote https://github.ibm.com/org/demo.git HEAD"

echo
[ $FAILS -eq 0 ] && echo "ALL PASSED" || echo "$FAILS FAILED"
echo "== What the upstream saw"
docker logs shspike-upstream 2>&1 | sed -E 's/ auth=/\t/' | sort | uniq -c
