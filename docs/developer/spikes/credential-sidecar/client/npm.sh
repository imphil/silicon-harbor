#!/bin/bash
# javascript-node image: npm install from an Artifactory npm registry, _authToken = placeholder.
source /spike/checks.sh
install_ca_debian
REG=//eu.artifactory.swg-devops.com/artifactory/api/npm/npm/
npm_install() {
  rm -rf /tmp/n && mkdir -p /tmp/n && cd /tmp/n &&
    printf 'registry=https:%s\n%s:_authToken=${ARTIFACTORY_TOKEN}\n' "$REG" "$REG" > .npmrc &&
    npm install --no-audit --no-fund --fetch-retries=0 shdemo && node -p 'require("shdemo")'
}
try "npm, default trust" npm_install
export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/silicon-harbor.crt
check "npm with NODE_EXTRA_CA_CERTS" npm_install
summary
