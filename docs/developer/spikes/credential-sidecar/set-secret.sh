#!/bin/sh
# Host side ("Silicon Harbor"): set-secret.sh <dir> <name> <header value>
# Writes the SDS file atomically (rename), which Envoy watches.
set -eu
dir=$1 name=$2 value=$3
tmp="$dir/.$name.tmp"
cat > "$tmp" <<EOF
resources:
- "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.Secret
  name: $name
  generic_secret:
    secret:
      inline_string: "$value"
EOF
chmod 644 "$tmp"
mv "$tmp" "$dir/$name.yaml"
