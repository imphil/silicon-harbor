#!/bin/sh
# Host side, the way Silicon Harbor would deliver a token:
#   printf '%s' "<Authorization header value>" | set-secret.sh <sidecar> <name>
# The value travels on stdin (never on a command line) through `docker exec`
# into the sidecar's tmpfs, so it never touches a disk and doesn't depend on
# file-change events crossing a bind mount (Rancher Desktop's VM). The rename
# makes Envoy load it.
set -eu
sidecar=$1 name=$2
value=$(cat)
printf 'resources:\n- "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.Secret\n  name: %s\n  generic_secret:\n    secret:\n      inline_string: "%s"\n' "$name" "$value" |
  docker exec -i "$sidecar" sh -c "cat > /etc/envoy/sds/.$name.tmp && mv /etc/envoy/sds/.$name.tmp /etc/envoy/sds/$name.yaml"
