# Spike: credential sidecar

Date: 2026-12-03 · Envoy v1.39.6 · Docker 29.9.2 · host: openSUSE Tumbleweed x86_64 ·
clients: git 2.56.1, curl 8.23.0, Node 26.13.1, Python 3.13 with pip 26.2.2

**Question:** can a dev container use github.ibm.com and Artifactory without
ever holding a real token? The idea is a sidecar container that adds the
credentials on the way out.

**Answer:** yes, for HTTPS clients. It takes a stock Envoy with its
`credential_injector` filter and a 50-line Lua filter. The dev container holds
only placeholders and Silicon Harbor's CA certificate. The sidecar replaces a
placeholder with the real token, and leaves every request that doesn't carry
one alone. The run used fake upstreams
that answer to the real hostnames on an internal Docker network, not the real
services.

## Result

| Check                                                                                | Result                                                                                   |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `curl` to the github.ibm.com API, placeholder as `token`, `Bearer` or Basic password | ✅ upstream receives the real token                                                      |
| `curl` to the API with no credentials                                                | ✅ passed through, no token added (401)                                                  |
| `curl` with a token that isn't the placeholder                                       | ✅ passed through unchanged (401)                                                        |
| `curl` with Artifactory's placeholder sent to github.ibm.com                         | ✅ passed through unchanged (401)                                                        |
| `curl` that sets the sidecar's internal marker header itself                         | ✅ marker removed, no token added (401)                                                  |
| `git clone` and `git push` over HTTPS (netrc with placeholders)                      | ✅ git asks without credentials, gets 401, retries with the placeholder                  |
| `pip install` from an Artifactory-style PyPI index                                   | ✅ including the absolute download URLs in the index                                     |
| Python `urllib`                                                                      | ✅ (needs a CA with proper extensions, see findings)                                     |
| Node `fetch`, default                                                                | ❌ Node trusts only its bundled CAs                                                      |
| Node `fetch` with `NODE_EXTRA_CA_CERTS` or `--use-system-ca`                         | ✅                                                                                       |
| Host that isn't intercepted (`other.example.com`)                                    | ✅ receives exactly what the client sent (the placeholder), certificate from the real CA |
| DNS in the dev container                                                             | ✅ Docker's embedded DNS (`127.0.0.11`), through the holder's network                    |
| Rotation: replace the token file on the sidecar                                      | ✅ effective within a second; the dev container is untouched                             |
| Sidecar stopped                                                                      | ✅ port 443 refused (fails closed)                                                       |
| Sidecar restarted                                                                    | ✅ works again; the dev container keeps running                                          |
| Dev container (root) flushes the redirect rules                                      | ✅ refused, no `NET_ADMIN`                                                               |
| Dev container reaches an Envoy admin interface                                       | ✅ none exists                                                                           |
| Real token anywhere in the dev container's files or process environments             | ✅ none found                                                                            |
| Dev container skips the proxy (upstream IP, no SNI)                                  | ✅ passed through with no credential, upstream answers 401                               |

## How it works

```text
            shared network namespace (owned by a holder container)
 ┌───────────────────────────────────────────────────────────────────────┐
 │  dev container                  Envoy sidecar (uid 101)                │
 │  placeholders, SH CA cert       real tokens (files), SH CA key         │
 │        │                                ▲                               │
 │        │ TCP :443 ── iptables REDIRECT ─┘ :15001                        │
 │        │            (not for uid 101 or loopback)                       │
 └────────┼────────────────────────────────┼──────────────────────────────┘
          │                                 │ SNI github.ibm.com / Artifactory:
          │                                 │   TLS with a cert from the SH CA,
          │                                 │   placeholder in Authorization → real token,
          │                                 │   new TLS upstream, normal verification
          │                                 │ any other SNI, or none:
          │                                 │   TCP passthrough to the original destination
          ▼                                 ▼
                              github.ibm.com, Artifactory, everything else
```

1. A **holder container** (`sleep infinity`, like a Kubernetes pause
   container) owns the network namespace. It is the one attached to the shared
   user-defined bridge network, so the namespace uses Docker's embedded DNS.
2. **Envoy** joins the holder's namespace and runs as uid 101. It has no admin
   interface.
3. A short-lived **init container** with `NET_ADMIN` adds a NAT rule: outbound
   TCP 443 goes to Envoy's port 15001, except Envoy's own traffic (uid 101) and
   loopback.
4. The **dev container** joins the same namespace without `NET_ADMIN`.
5. **Envoy** (see `envoy.yaml`):
   - Listener filters `original_dst` and `tls_inspector` recover the original
     destination and read the SNI.
   - One filter chain per intercepted host terminates TLS with a certificate
     from the Silicon Harbor CA.
   - `swap.lua` first removes any `x-sh-swap` header the client sent. It then
     decodes `Authorization` (`Bearer`, `token`, or the password in `Basic`).
     If that equals the host's placeholder, taken from the route's metadata, it
     adds `x-sh-swap: 1`.
   - `credential_injector` is wrapped in an `ExtensionWithMatcher` and skipped
     unless `x-sh-swap: 1` is present. When it runs, it replaces
     `Authorization` (`overwrite: true`) with a generic secret read from a
     file, which Envoy watches. The route removes `x-sh-swap` before the
     request goes upstream.
   - The upstream cluster for each host is fixed by name, uses TLS, and checks
     the hostname in the certificate. The client's destination IP doesn't
     matter for these hosts.
   - The default filter chain is `tcp_proxy` to an `ORIGINAL_DST` cluster.
     Other hosts aren't decrypted.
6. **Real tokens** live only in the sidecar's mounted files. They are full
   header values, for example `Basic base64(user:token)` for github.ibm.com and
   `Bearer token` for Artifactory. A file is replaced by renaming a new one
   into place.
7. **The dev container** has the Silicon Harbor CA in its system trust store,
   and placeholders in its environment and netrc. In the real design, the
   container's hook installs the CA.

## Findings

- **Only the placeholder is swapped.** Whether a request carries a credential
  stays the client's choice. Requests without one, or with any other value,
  reach the upstream exactly as sent. Our existing secrets layer delivers the
  placeholders, and the container's hook writes them into netrc and similar
  files, just as it does with real tokens today.
- **`credential_injector` alone always injects.** It has no condition. A route
  can't turn on a filter that is off by default when the route's config for
  it is empty (Envoy 1.39.6 rejects the config). `ExtensionWithMatcher` with a
  header match is the way to make the filter conditional.
- **The CA must be well-formed.** Python 3.13 verifies strictly and rejected a
  CA without `keyUsage`. The CA needs `basicConstraints=critical,CA:TRUE` and
  `keyUsage=critical,keyCertSign,cRLSign`. Leaf certificates need
  `authorityKeyIdentifier` and `subjectKeyIdentifier`. pip, which uses the
  system trust store, accepted the CA either way.
- **Node needs `NODE_EXTRA_CA_CERTS` or `--use-system-ca`.** The container's
  hook or image can set the variable.
- **Don't let the sidecar own the namespace.** With Envoy as the owner, a
  restart rebuilt the namespace, which wiped the redirect rules and would cut
  off any container that had joined it. A holder container avoids that.
- **The shared network moves to the holder.** The holder attaches to the
  user-defined bridge network that dev containers already use for Docker's
  embedded DNS, and the dev container gets `--network container:<holder>`.
  Name resolution in the dev container and in Envoy follows Docker's DNS, so
  changes on the host, such as a VPN's DNS servers, still apply. Docker
  rejects published ports and `--hostname` together with
  `--network container:`, so those settings belong to the holder as well.
- **No admin interface.** Envoy's admin interface would listen inside the
  shared namespace, where the dev container can reach it.
- **The client can't choose where the token goes.** Requests with an
  intercepted SNI always go to that host's cluster. Requests without SNI, or
  with another SNI, pass through without a credential.

## Not covered

- **The real services:**
  - Does github.ibm.com accept the `gh` OAuth token as a Basic password for both
    git and the REST API? Otherwise the sidecar needs a route per path, or a
    Bearer value for `/api/`.
  - Does Artifactory accept Bearer for pip, npm, Maven and Docker registry calls?
- **More clients:**
  - Java (Maven, Gradle): its own keystore.
  - conda.
  - npm: Node, so it needs the same CA setting as Node.
  - `gh` and `jf`: Go, so the system store.
- **HTTP/2:** Envoy offers h2 to clients. No check confirmed that it was used.
- **Port 80:** not intercepted. Plain HTTP to these hosts goes out without
  credentials.
- **Docker Desktop, Podman and Rancher Desktop:** the namespace and iptables
  setup runs inside their VM, so it should behave the same. Not verified.
  Envoy's file watching on bind mounts through virtiofs is also unverified.
- **Devsy:**
  - Devsy would have to start the holder (on the shared network), the sidecar
    and the init container, and run the dev container with
    `--network container:<holder>` in place of the network in `runArgs`.
  - Compose-based configurations could declare this themselves.
  - It is unverified whether Devsy's tunnel is affected.
  - For remote hosts, it is open how Silicon Harbor writes the token files.
- **Nested containers:** out of scope. By default dev containers are isolated
  and run no containers of their own. A Docker socket in the dev container
  would give access to the sidecar, and so to the tokens, in any design.

## Reproduce

```sh
docs/developer/spikes/credential-sidecar/run.sh [workdir]
```

Needs Docker, `openssl` and `python3`. The script pulls missing images, writes
keys and certificates into the work directory, runs all checks, and removes
its containers and network. It leaves the images in place.

| File                 | Role                                                     |
| -------------------- | -------------------------------------------------------- |
| `run.sh`             | the whole run                                            |
| `envoy.yaml`         | the sidecar                                              |
| `swap.lua`           | marks requests that carry the host's placeholder         |
| `redirect.sh`        | the init container's iptables rules                      |
| `set-secret.sh`      | writes a token file the way Silicon Harbor would         |
| `client/dev-test.sh` | checks in the javascript-node dev container              |
| `client/py-test.sh`  | checks in a Python container                             |
| `upstream/server.py` | fake github.ibm.com, Artifactory and `other.example.com` |
| `upstream/start.sh`  | the fake's git repository                                |
| `make_wheel.py`      | the package the fake Artifactory serves                  |
