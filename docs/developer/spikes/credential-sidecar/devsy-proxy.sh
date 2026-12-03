#!/bin/bash
# Devsy's own credential proxy (`devsy workspace up --credential-proxy`, fork)
# end to end, against the fake upstreams. Devsy starts the holder, the proxy
# and the redirect itself; this script only provides the fakes and secrets.
#
# Usage: devsy-proxy.sh <devsy binary> <dir with devsy-linux-amd64> [workdir]
#
# Hermetic: the workspace's network is created --internal beforehand, so
# nothing reaches the real hosts. Isolated: its own DEVSY_HOME, a file-backed secret
# store, no SSH config changes, no credential or agent forwarding.
source "$(dirname "$0")/lib.sh"
DEVSY_BIN=$(readlink -f "$1")
AGENT_DIR=$(readlink -f "$2")
prepare "${3:-$(mktemp -d)}"

REPO_NET=shspike-repo # electric-vapor-network in Silicon Harbor
WS_HOSTNAME=workspace.devsy.ibm.com
H=$(mktemp -d /tmp/shdp-XXXX) # short: Devsy puts sockets under DEVSY_HOME
AGENT_PORT=$((20000 + RANDOM % 10000))
python3 -m http.server "$AGENT_PORT" --bind 127.0.0.1 --directory "$AGENT_DIR" >/dev/null 2>&1 &
AGENT_SERVER=$!
E=(env -i PATH="$PATH" HOME="$HOME" USER="$USER" DEVSY_HOME="$H" DEVSY_UI=true LC_ALL=C
  DEVSY_SECRETS_BACKEND=file DEVSY_SECRETS_PASSPHRASE=spike-passphrase
  DEVSY_AGENT_URL="http://127.0.0.1:$AGENT_PORT/")
devsy() { "${E[@]}" "$DEVSY_BIN" "$@"; }
EXTRA_CONTAINERS=(shspike-db)
devsy_cleanup() {
  for ws in shpa shpb; do
    devsy workspace delete "$ws" --force --ignore-not-found --log-level error >/dev/null 2>&1 || true
  done
  kill "$AGENT_SERVER" 2>/dev/null || true
  docker rm -f devsy-shpa-holder devsy-shpa-proxy devsy-shpb-holder devsy-shpb-proxy >/dev/null 2>&1 || true
  rm -rf "$H"
  cleanup # the fakes' containers first: they are attached to the networks
  docker network rm $REPO_NET >/dev/null 2>&1 || true
}
trap devsy_cleanup EXIT

FAILS=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILS=$((FAILS + 1)); }
show() { [ -z "$1" ] || printf '%s\n' "$1" | sed 's/^/      /' | tail -"${2:-3}"; }
in_ws() { devsy workspace ssh "$1" --agent-forwarding=false --command "$2" --log-level error; }
check() { if out=$(in_ws "$1" "$3" 2>&1); then pass "$2"; else fail "$2"; fi; show "$out"; }
refuse() { if out=$(in_ws "$1" "$3" 2>&1); then fail "$2"; else pass "$2"; fi; show "$out" 2; }
proxy_status() { # Devsy prints JSON here (DEVSY_UI)
  devsy workspace credential status "$1" --log-level error | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["status"])'
}
expect() { # expect <description> <want> <got>
  if [ "$2" = "$3" ]; then pass "$1: $3"; else fail "$1: got '$3', want '$2'"; fi
}

echo "== Fakes"
pull $DEV
docker network rm $REPO_NET >/dev/null 2>&1 || true # left over from an aborted run
docker network create --driver bridge --internal $REPO_NET >/dev/null
cp -r "$HERE/workspace-proxy" "$WORK/workspace"
# Also published on a local port: before a volume clone, the host itself reads
# the repository (project secrets), which needs a way to the fake.
GIT_PORT=$((30000 + RANDOM % 10000))
docker run -d --name shspike-upstream --network bridge -p "127.0.0.1:$GIT_PORT:443" -e LOG_SOURCE=1 \
  -v "$WORK/upstream:/spike/upstream:ro" -v "$WORK/accept:/srv/accept:ro" -v "$WORK/workspace:/spike/workspace:ro" \
  $DEV /spike/upstream/start.sh >/dev/null
docker network connect --alias github.ibm.com --alias git.devsy.test \
  --alias eu.artifactory.swg-devops.com --alias other.example.com $REPO_NET shspike-upstream
# Another container on the repository's own network, as electric-vapor has.
docker run -d --name shspike-db --network $REPO_NET --network-alias db.repo $DEV sleep infinity >/dev/null

echo "== Secrets (what Silicon Harbor would store)"
python3 -I - "$WORK" "$REPO_NET" "$WS_HOSTNAME" >"$WORK/proxy-config.json" <<'PY'
import json, sys
work, network, hostname = sys.argv[1:]
read = lambda p: open(f"{work}/{p}").read()
cert, key = read("envoy/certs/intercept.crt"), read("envoy/certs/intercept.key")
hosts = [("github.ibm.com", "sh-placeholder-github", "SH_GITHUB_REAL"),
         ("git.devsy.test", "sh-placeholder-github", "SH_GITHUB_REAL"),
         ("eu.artifactory.swg-devops.com", "sh-placeholder-artifactory", "SH_ARTIFACTORY_REAL")]
# The fake upstreams' certificates come from the spike's stand-in for the public
# web PKI, which the proxy's image doesn't trust: hence upstreamCAs.
print(json.dumps({"ca": read("public/sh-ca.crt"), "upstreamCAs": read("public/upstream-ca.crt"),
    "network": network, "hostname": hostname, "hosts": [
    {"name": n, "placeholder": p, "certificate": cert, "key": key, "credential": c} for n, p, c in hosts]}))
PY
devsy provider add docker --log-level error >/dev/null 2>&1
for option in SSH_INJECT_GIT_CREDENTIALS SSH_INJECT_GITHUB_CREDENTIALS SSH_INJECT_DOCKER_CREDENTIALS GIT_SSH_SIGNATURE_FORWARDING; do
  devsy context set -o "$option=false" --log-level error
done
set_secret() { devsy secret set "$1" --stdin --log-level error; }
set_secret SH_PROXY_CONFIG <"$WORK/proxy-config.json"
printf '%s' "Basic $(printf 'demo:%s' "$GITHUB_REAL" | base64 -w0)" | set_secret SH_GITHUB_REAL
printf '%s' "Bearer $ARTIFACTORY_REAL" | set_secret SH_ARTIFACTORY_REAL
printf '%s\n' "$GITHUB_PLACEHOLDER" | set_secret SH_GITHUB_IBM_COM_TOKEN
set_secret SH_CA <"$WORK/public/sh-ca.crt"
UP_FLAGS=(--ide none --ide-launch skip --ssh-config "$WORK/ssh_config" --credential-proxy SH_PROXY_CONFIG
  --secret SH_GITHUB_IBM_COM_TOKEN,type=mount,target=GITHUB_IBM_COM_TOKEN
  --secret SH_CA,type=mount,target=SILICON_HARBOR_CA --log-level error)

if [ -z "${ONLY_CLONE:-}" ]; then
echo "== Workspace from a local folder"
if devsy workspace up "$WORK/workspace" --id shpa "${UP_FLAGS[@]}" --log-level info >"$WORK/up-a.log" 2>&1; then
  pass "workspace up --credential-proxy"
else
  fail "workspace up --credential-proxy"; tail -20 "$WORK/up-a.log"; exit 1
fi
HOLDER_ID=$(docker inspect -f '{{.Id}}' devsy-shpa-holder)
DEV_ID=$(docker ps -q --filter "label=sh.devsy.credential-proxy.holder=$HOLDER_ID" | head -1)
expect "dev container's network" "container:$HOLDER_ID" "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$DEV_ID")"
expect "holder's networks" "$REPO_NET" \
  "$(docker inspect -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}' devsy-shpa-holder | xargs)"
for ignored in "--network=bridge" "--hostname=ignored.example.com" "-p 127.0.0.1:18080:80" "--dns=192.0.2.1" "appPort"; do
  if grep -q -- "ignoring.*$ignored" "$WORK/up-a.log"; then pass "warned about $ignored"; else fail "no warning about $ignored"; fi
done
check shpa "hostname from the proxy configuration" "test \"\$(hostname)\" = $WS_HOSTNAME && hostname"
check shpa "runArgs other than the namespace's still apply (--init)" "test \"\$(cat /proc/1/comm)\" = docker-init"
expect "proxy runs as" "101:101" "$(docker inspect -f '{{.Config.User}}' devsy-shpa-proxy)"
expect "credential status" "running" "$(proxy_status shpa)"
check shpa "the hook wrote ~/.netrc with the placeholder" "grep -c sh-placeholder-github ~/.netrc"
check shpa "git clone from github.ibm.com through the proxy" \
  "rm -rf /tmp/demo && git clone -q https://github.ibm.com/org/demo.git /tmp/demo && cat /tmp/demo/README"
check shpa "curl with the placeholder gets the real token added" \
  "curl -sSf -H 'Authorization: token $GITHUB_PLACEHOLDER' https://github.ibm.com/api/v3/user"
if [ $FAILS -gt 0 ]; then
  echo "== Diagnostics"; docker logs --tail 20 devsy-shpa-proxy 2>&1 | sed 's/^/      /'
fi
check shpa "no credentials: passed through unchanged (401)" \
  "test \"\$(curl -sS -o /dev/null -w '%{http_code}' https://github.ibm.com/api/v3/user)\" = 401"
check shpa "the repository network's names resolve (db.repo)" "getent hosts db.repo"
refuse shpa "no real token in the workspace" \
  "grep -rlas spike''Real / --exclude-dir=proc --exclude-dir=sys; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -a spike''Real"
if docker run --rm --network $REPO_NET $DEV curl -sS --max-time 5 -k "https://$(docker inspect -f '{{(index .NetworkSettings.Networks "shspike-repo").IPAddress}}' devsy-shpa-holder):15001/" >/dev/null 2>&1; then
  fail "a neighbour reached the proxy"
else
  pass "a neighbour on the repository network can't reach the proxy"
fi

echo "== Rotation with credential sync"
GITHUB_REAL=gho_spikeRealGitHub2
echo "$GITHUB_REAL" >"$WORK/accept/github"
refuse shpa "upstream rotated, proxy not yet" "git ls-remote https://github.ibm.com/org/demo.git HEAD"
printf '%s' "Basic $(printf 'demo:%s' "$GITHUB_REAL" | base64 -w0)" | set_secret SH_GITHUB_REAL
devsy workspace credential sync shpa --credential-proxy SH_PROXY_CONFIG --log-level error && sleep 1
check shpa "after credential sync" "git ls-remote https://github.ibm.com/org/demo.git HEAD"

echo "== Proxy restarted behind Devsy's back"
docker restart devsy-shpa-proxy >/dev/null
expect "credential status" "waiting" "$(proxy_status shpa)"
devsy workspace credential sync shpa --credential-proxy SH_PROXY_CONFIG --log-level error
expect "credential status after sync" "running" "$(proxy_status shpa)"
check shpa "git works again" "git ls-remote https://github.ibm.com/org/demo.git HEAD"

echo "== Stop and start"
devsy workspace stop shpa --log-level error >/dev/null 2>&1
expect "credential status after stop" "stopped" "$(proxy_status shpa)"
expect "holder after stop" "false" "$(docker inspect -f '{{.State.Running}}' devsy-shpa-holder)"
if devsy workspace up shpa "${UP_FLAGS[@]}" >>"$WORK/up-a.log" 2>&1; then pass "workspace up again"; else fail "workspace up again"; tail -20 "$WORK/up-a.log"; fi
check shpa "git after the restart" "git ls-remote https://github.ibm.com/org/demo.git HEAD"
expect "same dev container" "$DEV_ID" "$(docker ps -q --filter "label=sh.devsy.credential-proxy.holder=$HOLDER_ID" | head -1)"

fi # ONLY_CLONE

echo "== Workspace cloned into a volume, through the proxy"
# The host's own git: only this repository, on the published port, with the
# fake's CA and token; none of the user's git configuration.
HOST_GIT=(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=4
  "GIT_CONFIG_KEY_0=url.https://git.devsy.test:$GIT_PORT/.insteadOf" "GIT_CONFIG_VALUE_0=https://git.devsy.test/"
  GIT_CONFIG_KEY_1=http.curloptResolve "GIT_CONFIG_VALUE_1=git.devsy.test:$GIT_PORT:127.0.0.1"
  GIT_CONFIG_KEY_2=http.sslCAInfo "GIT_CONFIG_VALUE_2=$WORK/public/upstream-ca.crt"
  GIT_CONFIG_KEY_3=http.extraHeader
  "GIT_CONFIG_VALUE_3=Authorization: Basic $(printf 'demo:%s' "$GITHUB_REAL" | base64 -w0)")
if "${E[@]}" "${HOST_GIT[@]}" "$DEVSY_BIN" workspace up --source git:https://git.devsy.test/org/workspace.git \
  --clone-into-volume --id shpb "${UP_FLAGS[@]}" >"$WORK/up-b.log" 2>&1; then
  pass "workspace up --clone-into-volume --credential-proxy"
  check shpb "the cloned source is there" "git -C \"\$(pwd)\" log --oneline -1 && test -f .devcontainer/devcontainer.json"
  # The workspace's netrc has no entry for this test-only host: the
  # placeholder (not secret) goes in the URL.
  check shpb "git in the workspace through the proxy" \
    "git ls-remote https://x:$GITHUB_PLACEHOLDER@git.devsy.test/org/workspace.git HEAD"
else
  fail "workspace up --clone-into-volume --credential-proxy"
  grep -iE "error|fatal|git|clone|exit code" "$WORK/up-b.log" | tail -25 | cut -c1-300
fi

if [ -z "${ONLY_CLONE:-}" ]; then
echo "== Delete"
devsy workspace delete shpa --force --log-level error >/dev/null 2>&1
expect "holder and proxy after delete" "" "$(docker ps -aq --filter name=devsy-shpa-)"
fi

echo
[ $FAILS -eq 0 ] && echo "ALL PASSED" || echo "$FAILS FAILED"
echo "== What the upstream saw"
HOLDER_B=$(docker inspect -f '{{(index .NetworkSettings.Networks "shspike-repo").IPAddress}}' devsy-shpb-holder 2>/dev/null || true)
echo "(from=$HOLDER_B is through workspace shpb's proxy)"
docker logs shspike-upstream 2>&1 | sed -E 's/ auth=/\t/' | sort | uniq -c
