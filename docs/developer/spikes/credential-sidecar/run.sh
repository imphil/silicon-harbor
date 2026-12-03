#!/bin/bash
# Credential sidecar spike: runs the whole experiment against fake upstreams on
# an internal Docker network, then removes its containers and network.
# Usage: run.sh [workdir]   (generated keys, certificates and secrets go there)
# Images used (and left in place): see the variables below.
set -euo pipefail

ENVOY=envoyproxy/envoy:v1.39.6
DEV=mcr.microsoft.com/devcontainers/javascript-node:5-26-trixie
PY=python:3.13-slim-trixie
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${1:-$(mktemp -d)}
NET=shspike-net

cleanup() {
  docker rm -f shspike-dev shspike-envoy shspike-pod shspike-upstream >/dev/null 2>&1 || true
  docker network rm $NET >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== Workdir $WORK"
mkdir -p "$WORK"/{public,envoy/certs,sds,upstream/certs,upstream/files,accept}
cp "$HERE"/client/*.sh "$WORK/public/"
cp "$HERE"/upstream/* "$WORK/upstream/"
cp "$HERE/envoy.yaml" "$HERE/swap.lua" "$WORK/envoy/"

echo "== Certificates"
CAEXT=(-addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -addext "subjectKeyIdentifier=hash")
ca() { # ca <cn> <out>
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj "/CN=$1" "${CAEXT[@]}" \
    -keyout "$2.key" -out "$2.crt" 2>/dev/null
}
leaf() { # leaf <cn> <ca> <sans> <out>
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$1" -keyout "$4.key" -out "$4.csr" 2>/dev/null
  openssl x509 -req -in "$4.csr" -CA "$2.crt" -CAkey "$2.key" -CAcreateserial -CAserial "$WORK/serial" -days 7 \
    -extfile <(printf "subjectAltName=%s\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\nbasicConstraints=critical,CA:FALSE\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n" "$3") \
    -out "$4.crt" 2>/dev/null
  rm "$4.csr"
}
ca "Spike Public CA" "$WORK/upstream/certs/ca"            # stands in for the public web PKI
ca "Silicon Harbor Spike CA" "$WORK/sh-ca"                 # the interception CA
leaf upstream "$WORK/upstream/certs/ca" "DNS:github.ibm.com,DNS:eu.artifactory.swg-devops.com,DNS:other.example.com" "$WORK/upstream/certs/server"
leaf intercept "$WORK/sh-ca" "DNS:github.ibm.com,DNS:eu.artifactory.swg-devops.com" "$WORK/envoy/certs/intercept"
cp "$WORK/sh-ca.crt" "$WORK/public/sh-ca.crt"
cp "$WORK/upstream/certs/ca.crt" "$WORK/public/upstream-ca.crt"
cp "$WORK/upstream/certs/ca.crt" "$WORK/envoy/certs/upstream-ca.crt"

echo "== Package and tokens (fake)"
python3 -I "$HERE/make_wheel.py" "$WORK/upstream/files"
echo gho_spikeRealGitHub1 >"$WORK/accept/github"
echo spikeRealArtifactory1 >"$WORK/accept/artifactory"
"$HERE/set-secret.sh" "$WORK/sds" github "Basic $(printf 'demo:gho_spikeRealGitHub1' | base64 -w0)"
"$HERE/set-secret.sh" "$WORK/sds" artifactory "Bearer spikeRealArtifactory1"
chmod -R a+rX "$WORK"
chmod 644 "$WORK"/envoy/certs/* "$WORK"/upstream/certs/*   # Envoy runs as uid 101

echo "== Containers"
for image in $ENVOY $DEV $PY; do docker image inspect $image >/dev/null 2>&1 || docker pull -q $image; done
# A user-defined bridge, like the shared network dev containers already use for
# Docker's embedded DNS. Internal here so nothing reaches the real hosts.
docker network create --driver bridge --internal $NET >/dev/null
docker run -d --name shspike-upstream --network $NET \
  --network-alias github.ibm.com --network-alias eu.artifactory.swg-devops.com --network-alias other.example.com \
  -v "$WORK/upstream:/spike/upstream:ro" -v "$WORK/accept:/srv/accept:ro" $DEV /spike/upstream/start.sh >/dev/null
# Holds the network namespace, like a Kubernetes pause container. It is the one
# attached to the network; the sidecar and the dev container join its namespace.
docker run -d --name shspike-pod --network $NET $PY sleep infinity >/dev/null
docker run -d --name shspike-envoy --network container:shspike-pod \
  -v "$WORK/envoy/envoy.yaml:/etc/envoy/envoy.yaml:ro" -v "$WORK/envoy/swap.lua:/etc/envoy/swap.lua:ro" -v "$WORK/envoy/certs:/etc/envoy/certs:ro" -v "$WORK/sds:/etc/envoy/sds:ro" \
  $ENVOY -c /etc/envoy/envoy.yaml --log-level warn >/dev/null
docker run --rm --network container:shspike-pod --cap-add NET_ADMIN -v "$HERE/redirect.sh:/redirect.sh:ro" $DEV /redirect.sh
sleep 2
if [ "$(docker inspect -f '{{.State.Running}}' shspike-envoy)" != true ]; then
  echo "Envoy is not running:"; docker logs shspike-envoy; exit 1
fi

CLIENT_ENV=(-e GITHUB_IBM_COM_TOKEN=sh-placeholder-github -e ARTIFACTORY_TOKEN=sh-placeholder-artifactory)
echo "== Dev container (javascript-node)"
docker run --rm --network container:shspike-pod "${CLIENT_ENV[@]}" -v "$WORK/public:/spike:ro" $DEV /spike/dev-test.sh
echo "== Python container"
docker run --rm --network container:shspike-pod "${CLIENT_ENV[@]}" -v "$WORK/public:/spike:ro" $PY /spike/py-test.sh

echo "== Rotation and sidecar restart"
docker run -d --name shspike-dev --network container:shspike-pod -v "$WORK/public:/spike:ro" $DEV sleep infinity >/dev/null
docker exec shspike-dev sh -c 'cp /spike/sh-ca.crt /usr/local/share/ca-certificates/sh.crt && update-ca-certificates >/dev/null 2>&1'
api() { docker exec shspike-dev curl -sS -o /dev/null -w "%{http_code}\n" --max-time 5 -H "Authorization: token sh-placeholder-github" https://github.ibm.com/api/v3/user 2>/dev/null || true; }
printf '%-40s %s\n' "before rotation:" "$(api)"
echo gho_spikeRealGitHub2 >"$WORK/accept/github"
printf '%-40s %s\n' "upstream rotated, sidecar not yet:" "$(api)"
"$HERE/set-secret.sh" "$WORK/sds" github "Basic $(printf 'demo:gho_spikeRealGitHub2' | base64 -w0)"
sleep 1
printf '%-40s %s\n' "sidecar secret file replaced:" "$(api)"
docker stop -t 1 shspike-envoy >/dev/null
printf '%-40s %s\n' "sidecar stopped:" "$(api)"
docker start shspike-envoy >/dev/null
sleep 2
printf '%-40s %s\n' "sidecar started again:" "$(api)"

echo "== What the upstream saw"
docker logs shspike-upstream 2>&1 | sort | uniq -c
