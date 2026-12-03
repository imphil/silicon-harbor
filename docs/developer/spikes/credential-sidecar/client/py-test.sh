#!/bin/sh
# Python container (python:3.13-slim): pip against Artifactory's PyPI layout.
set -u
export PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore PIP_NO_CACHE_DIR=1
cp /spike/sh-ca.crt /usr/local/share/ca-certificates/silicon-harbor.crt
cp /spike/upstream-ca.crt /usr/local/share/ca-certificates/spike-public.crt
update-ca-certificates >/dev/null 2>&1
python -m pip --version
INDEX="https://demo:${ARTIFACTORY_TOKEN}@eu.artifactory.swg-devops.com/artifactory/api/pypi/pypi/simple"

echo "== urllib (OpenSSL default paths)"
python -c 'import os, urllib.request as u; r = u.Request("https://eu.artifactory.swg-devops.com/artifactory/api/system/ping", headers={"Authorization": "Bearer " + os.environ["ARTIFACTORY_TOKEN"]}); print(u.urlopen(r).read().decode())' 2>&1 | tail -1

echo "== Name constraints: rogue.example.com (expect a verification error)"
python -c 'import urllib.request as u; print(u.urlopen("https://rogue.example.com/").status)' 2>&1 | tail -1

echo "== pip install, default trust"
if python -m pip install -q --index-url "$INDEX" shdemo 2>&1 | tail -3; python -c 'import shdemo' 2>/dev/null; then
  echo "PASS  pip default"
else
  echo "FAIL  pip default"
  echo "== pip install, PIP_CERT=system bundle"
  PIP_CERT=/etc/ssl/certs/ca-certificates.crt python -m pip install -q --index-url "$INDEX" shdemo 2>&1 | tail -3
fi
python -c 'import shdemo; print("PASS  import shdemo:", shdemo.MESSAGE)' 2>&1
