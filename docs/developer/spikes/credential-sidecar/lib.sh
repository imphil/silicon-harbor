# Shared setup for run.sh, clients.sh and devsy.sh. Source it, call prepare and
# start_stack; cleanup runs on exit.
set -euo pipefail

ENVOY=envoyproxy/envoy:v1.39.6
DEV=mcr.microsoft.com/devcontainers/javascript-node:5-26-trixie
PY=python:3.13-slim-trixie
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
NET=shspike-net
GITHUB_PLACEHOLDER=sh-placeholder-github
ARTIFACTORY_PLACEHOLDER=sh-placeholder-artifactory
CLIENT_ENV=(-e "GITHUB_IBM_COM_TOKEN=$GITHUB_PLACEHOLDER" -e "ARTIFACTORY_TOKEN=$ARTIFACTORY_PLACEHOLDER")
# Fake "real" tokens. The upstream accepts only these.
GITHUB_REAL=gho_spikeRealGitHub1
ARTIFACTORY_REAL=spikeRealArtifactory1

# Scripts add their own containers, volumes and images here.
EXTRA_CONTAINERS=()
EXTRA_VOLUMES=()
EXTRA_IMAGES=()

cleanup() {
  docker rm -f shspike-dev shspike-envoy shspike-pod shspike-upstream shspike-rogue "${EXTRA_CONTAINERS[@]}" >/dev/null 2>&1 || true
  docker network rm $NET >/dev/null 2>&1 || true
  [ ${#EXTRA_VOLUMES[@]} -eq 0 ] || docker volume rm "${EXTRA_VOLUMES[@]}" >/dev/null 2>&1 || true
  [ ${#EXTRA_IMAGES[@]} -eq 0 ] || docker rmi "${EXTRA_IMAGES[@]}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

pull() { for image in "$@"; do docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null; done; }

# prepare <workdir>: certificates, packages, accepted tokens.
prepare() {
  WORK=$1
  echo "== Workdir $WORK"
  mkdir -p "$WORK"/{public,envoy/certs,upstream/certs,upstream/files,accept}
  cp "$HERE"/client/* "$WORK/public/"
  cp "$HERE"/upstream/* "$WORK/upstream/"
  cp "$HERE/envoy.yaml" "$HERE/swap.lua" "$WORK/envoy/"

  local caext=(-addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -addext "subjectKeyIdentifier=hash")
  ca() { # ca <cn> <out> [extra openssl args]
    local cn=$1 out=$2; shift 2
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj "/CN=$cn" "${caext[@]}" "$@" \
      -keyout "$out.key" -out "$out.crt" 2>/dev/null
  }
  leaf() {
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$1" -keyout "$4.key" -out "$4.csr" 2>/dev/null
    openssl x509 -req -in "$4.csr" -CA "$2.crt" -CAkey "$2.key" -CAcreateserial -CAserial "$WORK/serial" -days 7 \
      -extfile <(printf "subjectAltName=%s\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\nbasicConstraints=critical,CA:FALSE\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n" "$3") \
      -out "$4.crt" 2>/dev/null
    rm "$4.csr"
  }
  ca "Spike Public CA" "$WORK/upstream/certs/ca"   # stands in for the public web PKI

  # The interception CA, in two levels. Containers trust the root. The root
  # signs one intermediate that may only vouch for the intercepted hosts, then
  # its key is deleted. Java ignores name constraints on a trusted root but
  # enforces them on intermediates; every client enforces them there.
  local permitted="permitted;DNS:github.ibm.com,permitted;DNS:eu.artifactory.swg-devops.com,permitted;DNS:git.devsy.test"
  ca "Silicon Harbor Spike CA" "$WORK/sh-ca" -addext "nameConstraints=critical,$permitted"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=Silicon Harbor Spike Intermediate" \
    -keyout "$WORK/sh-int.key" -out "$WORK/sh-int.csr" 2>/dev/null
  openssl x509 -req -in "$WORK/sh-int.csr" -CA "$WORK/sh-ca.crt" -CAkey "$WORK/sh-ca.key" -CAcreateserial \
    -CAserial "$WORK/serial" -days 7 -out "$WORK/sh-int.crt" 2>/dev/null -extfile <(printf '%s\n' \
    "basicConstraints=critical,CA:TRUE,pathlen:0" "keyUsage=critical,keyCertSign,cRLSign" \
    "nameConstraints=critical,$permitted" "subjectKeyIdentifier=hash" "authorityKeyIdentifier=keyid")
  rm "$WORK/sh-int.csr" "$WORK/sh-ca.key"   # nothing can sign with the root any more

  leaf upstream "$WORK/upstream/certs/ca" "DNS:github.ibm.com,DNS:eu.artifactory.swg-devops.com,DNS:other.example.com,DNS:git.devsy.test" "$WORK/upstream/certs/server"
  leaf intercept "$WORK/sh-int" "DNS:github.ibm.com,DNS:eu.artifactory.swg-devops.com,DNS:git.devsy.test" "$WORK/envoy/certs/intercept"
  # What a leaked intermediate key could try: a certificate for a host outside the constraints.
  leaf rogue "$WORK/sh-int" "DNS:rogue.example.com" "$WORK/upstream/certs/rogue"
  # Servers send the intermediate with their certificate.
  cat "$WORK/sh-int.crt" >>"$WORK/envoy/certs/intercept.crt"
  cat "$WORK/sh-int.crt" >>"$WORK/upstream/certs/rogue.crt"
  cp "$WORK/sh-ca.crt" "$WORK/public/sh-ca.crt"
  cp "$WORK/upstream/certs/ca.crt" "$WORK/public/upstream-ca.crt"
  cp "$WORK/upstream/certs/ca.crt" "$WORK/envoy/certs/upstream-ca.crt"

  python3 -I "$HERE/make_packages.py" "$WORK/upstream/files" >/dev/null
  echo "$GITHUB_REAL" >"$WORK/accept/github"
  echo "$ARTIFACTORY_REAL" >"$WORK/accept/artifactory"
  chmod -R a+rX "$WORK"
  chmod 644 "$WORK"/envoy/certs/* "$WORK"/upstream/certs/*   # Envoy runs as uid 101
}

# deliver_tokens: what Silicon Harbor does after starting (or restarting) the sidecar.
deliver_tokens() {
  printf '%s' "Basic $(printf 'demo:%s' "$GITHUB_REAL" | base64 -w0)" | "$HERE/set-secret.sh" shspike-envoy github
  printf '%s' "Bearer $ARTIFACTORY_REAL" | "$HERE/set-secret.sh" shspike-envoy artifactory
}

wait_listening() { # Envoy's port 15001 is 3A99 in /proc/net/tcp
  for _ in $(seq 50); do
    docker exec shspike-envoy grep -q ':3A99 00000000:0000 0A' /proc/net/tcp 2>/dev/null && return 0
    sleep 0.2
  done
  echo "Envoy is not listening:"; docker logs shspike-envoy; return 1
}

# start_sidecar: Envoy waits for its tokens in a tmpfs, then starts.
start_sidecar() {
  docker run -d --name shspike-envoy --network container:shspike-pod --user 101:101 \
    --tmpfs /etc/envoy/sds:uid=101,gid=101,mode=0700 \
    -v "$WORK/envoy/envoy.yaml:/etc/envoy/envoy.yaml:ro" -v "$WORK/envoy/swap.lua:/etc/envoy/swap.lua:ro" \
    -v "$WORK/envoy/certs:/etc/envoy/certs:ro" --entrypoint /bin/sh $ENVOY -c \
    'until [ -f /etc/envoy/sds/github.yaml ] && [ -f /etc/envoy/sds/artifactory.yaml ]; do sleep 0.2; done
     exec envoy -c /etc/envoy/envoy.yaml --log-level warn' >/dev/null
}

start_stack() {
  pull $ENVOY $DEV $PY
  # A user-defined bridge, like the shared network dev containers already use
  # for Docker's embedded DNS. Internal here so nothing reaches the real hosts.
  docker network create --driver bridge --internal $NET >/dev/null
  docker run -d --name shspike-upstream --network $NET \
    --network-alias github.ibm.com --network-alias eu.artifactory.swg-devops.com --network-alias other.example.com \
    -v "$WORK/upstream:/spike/upstream:ro" -v "$WORK/accept:/srv/accept:ro" $DEV /spike/upstream/start.sh >/dev/null
  # Serves a certificate for rogue.example.com signed by the Silicon Harbor CA,
  # outside its name constraints. Not intercepted: clients see it directly.
  docker run -d --name shspike-rogue --network $NET --network-alias rogue.example.com \
    -e CERT=/spike/upstream/certs/rogue.crt -e KEY=/spike/upstream/certs/rogue.key \
    -v "$WORK/upstream:/spike/upstream:ro" -v "$WORK/accept:/srv/accept:ro" $DEV python3 -u /spike/upstream/server.py >/dev/null
  # Holds the network namespace, like a Kubernetes pause container. It is the
  # one attached to the network; the sidecar and the dev container join it.
  docker run -d --name shspike-pod --network $NET $PY sleep infinity >/dev/null
  start_sidecar
  deliver_tokens
  wait_listening
  docker run --rm --network container:shspike-pod --cap-add NET_ADMIN -v "$HERE/redirect.sh:/redirect.sh:ro" $DEV /redirect.sh >/dev/null
  echo "== Stack up (upstream, holder, sidecar, redirect)"
}

# in_pod <image> [docker run args...] -- <command...>: a client in the holder's namespace.
in_pod() {
  local image=$1; shift
  local args=()
  while [ "$1" != "--" ]; do args+=("$1"); shift; done
  shift
  docker run --rm --network container:shspike-pod "${CLIENT_ENV[@]}" -v "$WORK/public:/spike:ro" "${args[@]}" "$image" "$@"
}
