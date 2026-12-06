#!/bin/bash
# Reference onSecretsChangedCommand for RHEL 8 and 9: adds the certificate
# authorities in /run/secrets/EXTRA_CA_CERTS (one PEM certificate or a bundle)
# to the system trust store. Red Hat's packages use that store: git, curl,
# Python and pip, Node and every OpenJDK. Safe to run again: Devsy runs it
# whenever the files in /run/secrets change, and the file replaces what an
# earlier run added.
#
# devcontainer.json:
#   "customizations": { "devsy": { "onSecretsChangedCommand": "bash .devcontainer/secrets-changed.sh" } },
#   "containerEnv": { "NODE_EXTRA_CA_CERTS": "/run/secrets/EXTRA_CA_CERTS" }
# (for a Node that brings its own certificates, like the one of an IDE server)
#
# Runs as the remote user; uses sudo to write the trust store.
set -eu
CA=/run/secrets/EXTRA_CA_CERTS
[ -f "$CA" ] || exit 0 # no certificate authorities passed

as_root() {
  if [ "$(id -u)" = 0 ]; then "$@"
  else sudo -n "$@"
  fi
}

as_root install -m 644 "$CA" /etc/pki/ca-trust/source/anchors/extra-ca.pem
as_root update-ca-trust
echo "secrets-changed: trusting the certificate authorities in $CA"
