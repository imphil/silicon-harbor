#!/bin/bash
# Dev container (javascript-node image). Sees only placeholders and CA certificates.
set -u
FAILS=0
check() { # check <description> <command...>: PASS when the command succeeds
  local desc=$1; shift
  if out=$("$@" 2>&1); then echo "PASS  $desc"; else echo "FAIL  $desc"; FAILS=$((FAILS + 1)); fi
  [ -n "$out" ] && printf '%s\n' "$out" | sed 's/^/      /' | head -8
}
refuse() { # refuse <description> <command...>: PASS when the command fails
  local desc=$1; shift
  if out=$("$@" 2>&1); then echo "FAIL  $desc"; FAILS=$((FAILS + 1)); else echo "PASS  $desc"; fi
  [ -n "$out" ] && printf '%s\n' "$out" | sed 's/^/      /' | head -4
}
as_dev() { runuser -u node -- env HOME=/home/node GITHUB_IBM_COM_TOKEN="$GITHUB_IBM_COM_TOKEN" ARTIFACTORY_TOKEN="$ARTIFACTORY_TOKEN" "$@"; }

echo "== CA install (the container hook's job)"
cp /spike/sh-ca.crt /usr/local/share/ca-certificates/silicon-harbor.crt
cp /spike/upstream-ca.crt /usr/local/share/ca-certificates/spike-public.crt  # stands in for the public PKI
update-ca-certificates >/dev/null 2>&1 && echo "installed"

echo "== Files the hook writes, with placeholders"
cat > /home/node/.netrc <<EOF
machine github.ibm.com login demo password $GITHUB_IBM_COM_TOKEN
machine eu.artifactory.swg-devops.com login demo password $ARTIFACTORY_TOKEN
EOF
chown node /home/node/.netrc && chmod 600 /home/node/.netrc
as_dev git config --global user.name dev
as_dev git config --global user.email dev@example.invalid
as_dev git config --global init.defaultBranch main

echo "== DNS"
check "Docker's embedded DNS (via the holder's network)" grep -x "nameserver 127.0.0.11" /etc/resolv.conf

echo "== Who signs what the client sees"
for h in github.ibm.com eu.artifactory.swg-devops.com other.example.com; do
  printf '%-32s ' "$h"; openssl s_client -connect $h:443 -servername $h </dev/null 2>/dev/null | grep -m1 '^issuer='
done

echo "== github.ibm.com"
check "API with the placeholder token" as_dev curl -sSf -H "Authorization: token $GITHUB_IBM_COM_TOKEN" https://github.ibm.com/api/v3/user
check "API with the placeholder as Basic password" as_dev curl -sSf -u "anyone:$GITHUB_IBM_COM_TOKEN" https://github.ibm.com/api/v3/user
refuse "API with no credentials (passed through, no token added)" as_dev curl -sSf https://github.ibm.com/api/v3/user
refuse "API with some other token (passed through unchanged)" as_dev curl -sSf -H "Authorization: token not-the-placeholder" https://github.ibm.com/api/v3/user
refuse "API with a self-set swap mark and no credentials" as_dev curl -sSf -H "x-sh-swap: 1" https://github.ibm.com/api/v3/user
refuse "API with Artifactory's placeholder (wrong host)" as_dev curl -sSf -H "Authorization: Bearer $ARTIFACTORY_TOKEN" https://github.ibm.com/api/v3/user
check "git clone (netrc placeholder)" as_dev git clone -q https://github.ibm.com/org/demo.git /tmp/demo
check "git push" as_dev sh -c 'cd /tmp/demo && echo change >> README && git commit -qam change && git push -q origin main'
check "git ls-remote sees the push" as_dev git ls-remote https://github.ibm.com/org/demo.git main

echo "== Artifactory"
check "HTTP/2 between client and sidecar" as_dev sh -c 'v=$(curl -sS -o /dev/null -w "%{http_version}" --http2 -H "Authorization: Bearer $ARTIFACTORY_TOKEN" https://eu.artifactory.swg-devops.com/artifactory/api/system/ping) && echo "HTTP/$v" && [ "$v" = 2 ]'
check "curl ping with the placeholder" as_dev curl -sSf -H "Authorization: Bearer $ARTIFACTORY_TOKEN" https://eu.artifactory.swg-devops.com/artifactory/api/system/ping
NODE_FETCH='fetch("https://eu.artifactory.swg-devops.com/artifactory/api/system/ping",{headers:{authorization:"Bearer "+process.env.ARTIFACTORY_TOKEN}}).then(r=>{if(!r.ok)throw new Error("HTTP "+r.status);return r}).then(r=>r.text()).then(t=>console.log(t)).catch(e=>{console.error(e.cause?.code||e.message);process.exit(1)})'
refuse "node fetch, default trust (bundled CAs only)" as_dev node -e "$NODE_FETCH"
check "node fetch, NODE_EXTRA_CA_CERTS" as_dev env NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/silicon-harbor.crt node -e "$NODE_FETCH"
check "node fetch, --use-system-ca" as_dev node --use-system-ca -e "$NODE_FETCH"

echo "== Name constraints: a certificate from the Silicon Harbor CA for another host"
refuse "curl rejects rogue.example.com" as_dev curl -sS --max-time 5 https://rogue.example.com/
ROGUE_FETCH='fetch("https://rogue.example.com/").then(r=>console.log("HTTP "+r.status)).catch(e=>{console.error((e.cause?.code||"")+": "+(e.cause?.message||e.message));process.exit(1)})'
refuse "node (NODE_EXTRA_CA_CERTS) rejects rogue.example.com" as_dev env NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/silicon-harbor.crt node -e "$ROGUE_FETCH"
refuse "node (--use-system-ca) rejects rogue.example.com" as_dev node --use-system-ca -e "$ROGUE_FETCH"

echo "== A host that is not intercepted"
check "other.example.com receives exactly what the client sent" as_dev curl -sSf -H "Authorization: Bearer $GITHUB_IBM_COM_TOKEN" https://other.example.com/

echo "== Escape attempts (root in the dev container)"
refuse "flush the redirect rules" iptables -t nat -F OUTPUT
refuse "reach an Envoy admin interface" curl -sS --max-time 3 http://127.0.0.1:9901/config_dump
no_token_anywhere() { # the fake real tokens all start with this; built at runtime so this file doesn't match
  local pat="spike""Real" hits
  hits=$(grep -rlas "$pat" / --exclude-dir=proc --exclude-dir=sys; cat /proc/[0-9]*/environ 2>/dev/null | tr '\0' '\n' | grep -a "$pat")
  [ -z "$hits" ] || { printf '%s\n' "$hits"; return 1; }
}
check "no real token on disk or in any process environment" no_token_anywhere
refuse "skip the proxy by talking to the upstream IP without SNI" sh -c 'curl -sSf -k --max-time 5 https://$(getent hosts github.ibm.com | cut -d" " -f1)/api/v3/user -H "Host: github.ibm.com"'

echo
[ $FAILS -eq 0 ] && echo "ALL PASSED" || echo "$FAILS FAILED"
