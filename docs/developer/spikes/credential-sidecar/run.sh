#!/bin/bash
# Credential sidecar spike, base checks: runs against fake upstreams on an
# internal Docker network, then removes its containers and network.
# Usage: run.sh [workdir]   (generated keys, certificates and packages go there)
source "$(dirname "$0")/lib.sh"
prepare "${1:-$(mktemp -d)}"
start_stack

echo "== Dev container (javascript-node)"
in_pod $DEV -- /spike/dev-test.sh
echo "== Python container"
in_pod $PY -- /spike/py-test.sh

echo "== A neighbour on the same Docker network"
HOLDER_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' shspike-pod)
if docker run --rm --network $NET -v "$WORK/public:/spike:ro" $DEV sh -c "
  cp /spike/sh-ca.crt /usr/local/share/ca-certificates/sh.crt && update-ca-certificates >/dev/null 2>&1
  curl -sS --max-time 5 -o /dev/null --connect-to github.ibm.com:443:$HOLDER_IP:15001 \
    -H 'Authorization: token $GITHUB_PLACEHOLDER' https://github.ibm.com/api/v3/user" 2>&1 | sed 's/^/      /'; then
  echo "FAIL  a neighbour reached the sidecar at $HOLDER_IP:15001"
else
  echo "PASS  a neighbour can't reach the sidecar (listener on loopback only)"
fi

echo "== Rotation and sidecar restart"
docker run -d --name shspike-dev --network container:shspike-pod -v "$WORK/public:/spike:ro" $DEV sleep infinity >/dev/null
docker exec shspike-dev sh -c 'cp /spike/sh-ca.crt /usr/local/share/ca-certificates/sh.crt && update-ca-certificates >/dev/null 2>&1'
api() { docker exec shspike-dev curl -sS -o /dev/null -w "%{http_code}\n" --max-time 5 -H "Authorization: token $GITHUB_PLACEHOLDER" https://github.ibm.com/api/v3/user 2>/dev/null || true; }
row() { printf '%-48s %s\n' "$1" "$(api)"; }
row "before rotation:"
GITHUB_REAL=gho_spikeRealGitHub2
echo "$GITHUB_REAL" >"$WORK/accept/github"
row "upstream rotated, sidecar not yet:"
deliver_tokens
sleep 1
row "new token delivered (docker exec):"
docker stop -t 1 shspike-envoy >/dev/null
row "sidecar stopped:"
docker start shspike-envoy >/dev/null
sleep 2
row "sidecar started, tokens not yet delivered:"
deliver_tokens
wait_listening
row "tokens delivered again:"

echo "== What the upstream saw"
docker logs shspike-upstream 2>&1 | sort | uniq -c
