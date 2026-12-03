#!/bin/bash
# javascript-node + gh + jf (Go; system trust store).
source /spike/checks.sh
install_ca_debian
export GH_HOST=github.ibm.com JFROG_CLI_AVOID_NEW_VERSION_WARNING=true CI=true
echo "$(gh --version | head -1); $(jf --version)"
refuse "gh without a token (refuses to run)" env -u GH_ENTERPRISE_TOKEN gh api user
check "gh api user, placeholder as GH_ENTERPRISE_TOKEN" env GH_ENTERPRISE_TOKEN="$GITHUB_IBM_COM_TOKEN" gh api user --jq .login
try "gh auth status, placeholder as GH_ENTERPRISE_TOKEN" env GH_ENTERPRISE_TOKEN="$GITHUB_IBM_COM_TOKEN" gh auth status --hostname github.ibm.com
URL=https://eu.artifactory.swg-devops.com/artifactory
check "jf rt ping, placeholder as access token" jf rt ping --url "$URL" --access-token "$ARTIFACTORY_TOKEN"
check "jf rt ping, user + placeholder as password" jf rt ping --url "$URL" --user demo --password "$ARTIFACTORY_TOKEN"
check "jf config add, placeholder as access token" jf config add sh --artifactory-url "$URL" --access-token "$ARTIFACTORY_TOKEN" --interactive=false
check "jf rt curl with the saved server" jf rt curl -s -XGET /api/system/version --server-id sh
refuse "jf (Go) rejects rogue.example.com" jf rt ping --url https://rogue.example.com/artifactory --access-token "$ARTIFACTORY_TOKEN"
refuse "gh (Go) rejects rogue.example.com" env GH_HOST=rogue.example.com GH_ENTERPRISE_TOKEN=x gh api user
summary
