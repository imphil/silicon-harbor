#!/bin/bash
# The container's own reaction to Silicon Harbor's secrets: trust the CA and
# write netrc with the placeholders. Runs as the remote user.
set -eu
S=/run/secrets
if [ -f $S/SILICON_HARBOR_CA ]; then
  sudo install -m 644 $S/SILICON_HARBOR_CA /usr/local/share/ca-certificates/silicon-harbor.crt
  sudo update-ca-certificates >/dev/null 2>&1
fi
{
  if [ -f $S/GITHUB_IBM_COM_TOKEN ]; then
    echo "machine github.ibm.com login x-access-token password $(cat $S/GITHUB_IBM_COM_TOKEN)"
  fi
  if [ -f $S/ARTIFACTORY_TOKEN ]; then
    echo "machine eu.artifactory.swg-devops.com login demo password $(cat $S/ARTIFACTORY_TOKEN)"
  fi
} >~/.netrc.tmp
chmod 600 ~/.netrc.tmp && mv ~/.netrc.tmp ~/.netrc
echo "secrets applied: CA trusted, ~/.netrc written"
