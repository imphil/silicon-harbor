#!/bin/bash
# Silicon Harbor's reference onSecretsChangedCommand: trust the credential
# sidecar's certificate authority (/run/secrets/SILICON_HARBOR_CA) wherever
# tools look for trusted certificates. Safe to run again: Silicon Harbor runs
# it whenever the files in /run/secrets change (a new CA, a changed w3id).
#
# devcontainer.json:
#   "customizations": { "devsy": { "onSecretsChangedCommand": "bash .devcontainer/secrets-changed.sh" } },
#   "containerEnv": { "NODE_EXTRA_CA_CERTS": "/run/secrets/SILICON_HARBOR_CA" }
#
# Runs as the remote user; uses sudo where it must write system files.
set -u
CA=/run/secrets/SILICON_HARBOR_CA
NAME=silicon-harbor
[ -f "$CA" ] || exit 0 # not started by Silicon Harbor

as_root() {
  if [ "$(id -u)" = 0 ]; then "$@"
  elif command -v sudo >/dev/null && sudo -n true 2>/dev/null; then sudo "$@"
  else echo "secrets-changed: needs root for: $*" >&2; return 1
  fi
}

# System trust store: git, curl, wget, gh, jf, pip (truststore), Python's ssl, dnf.
if [ -d /usr/local/share/ca-certificates ] && command -v update-ca-certificates >/dev/null; then
  as_root install -m 644 "$CA" "/usr/local/share/ca-certificates/$NAME.crt" &&
    as_root update-ca-certificates >/dev/null 2>&1 # Debian, Ubuntu, Alpine
elif [ -d /etc/pki/ca-trust/source/anchors ]; then
  as_root install -m 644 "$CA" "/etc/pki/ca-trust/source/anchors/$NAME.crt" &&
    as_root update-ca-trust # RHEL, AlmaLinux, Fedora
fi
for bundle in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt; do
  [ -f "$bundle" ] && SYSTEM_BUNDLE=$bundle && break
done

# Java: every JDK's cacerts (Maven, Gradle, sbt, Java tools).
for keytool in $(
  { command -v keytool; ls /usr/lib/jvm/*/bin/keytool /opt/java/*/bin/keytool \
      ${JAVA_HOME:+"$JAVA_HOME/bin/keytool"} 2>/dev/null; } | xargs -r readlink -f | sort -u
); do
  as_root "$keytool" -delete -cacerts -storepass changeit -alias "$NAME" >/dev/null 2>&1
  as_root "$keytool" -importcert -noprompt -cacerts -storepass changeit -alias "$NAME" -file "$CA" >/dev/null ||
    echo "secrets-changed: $keytool could not import the CA" >&2
done

# conda ignores the system store: point it at the system bundle (which now
# contains the CA).
if command -v conda >/dev/null && [ -n "${SYSTEM_BUNDLE:-}" ]; then
  conda config --set ssl_verify "$SYSTEM_BUNDLE" >/dev/null
fi

# Node and npm read NODE_EXTRA_CA_CERTS (set it in containerEnv, see above);
# for login shells started without it:
if [ -d /etc/profile.d ]; then
  echo "export NODE_EXTRA_CA_CERTS=$CA" | as_root tee /etc/profile.d/$NAME-ca.sh >/dev/null
fi

echo "secrets-changed: the credential sidecar's CA is trusted"
