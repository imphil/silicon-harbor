#!/bin/bash
# Miniforge image: conda create from an Artifactory conda channel, placeholder as Basic password.
source /spike/checks.sh
export CONDA_REMOTE_MAX_RETRIES=0 CONDA_NUMBER_CHANNEL_NOTICES=0
CHANNEL="https://demo:${ARTIFACTORY_TOKEN}@eu.artifactory.swg-devops.com/artifactory/api/conda/conda-local"
n=0
create() { n=$((n + 1)); conda create -y -q -p /tmp/env$n --override-channels -c "$CHANNEL" shdemo >/dev/null && cat /tmp/env$n/share/shdemo/message.txt; }
conda --version
if command -v update-ca-certificates >/dev/null; then install_ca_debian; echo "system store: CA installed"; fi
try "conda, default (its own certifi bundle)" create
export CONDA_SSL_VERIFY=truststore
try "conda, ssl_verify: truststore (system store)" create
cat "$(python -c 'import certifi; print(certifi.where())')" /spike/sh-ca.crt > /tmp/bundle.pem
export CONDA_SSL_VERIFY=/tmp/bundle.pem
check "conda, ssl_verify: a bundle that includes the CA" create
summary
