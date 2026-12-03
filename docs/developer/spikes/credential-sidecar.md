# Spike: credential sidecar

Date: 2026-12-03 · Envoy v1.39.6 · Docker CE 29.9.2 · Devsy v1.27.1-phw.10 ·
host: openSUSE Tumbleweed x86_64

**Question:** can a dev container use github.ibm.com and Artifactory without
ever holding a real token? The idea is a sidecar container that adds the
credentials on the way out.

**Answer:** yes, for HTTPS clients. It takes a stock Envoy with its
`credential_injector` filter and a 50-line Lua filter. The dev container holds
only placeholders and Silicon Harbor's CA certificate. The sidecar replaces a
placeholder with the real token, and leaves every request that doesn't carry
one alone. git, curl, pip, npm, Maven, Gradle, conda, dnf, `gh` and `jf` all
work through it, as does a real `devsy workspace up`. Each tool needs the CA in
the trust store it actually uses.

The runs used fake upstreams that answer to the real hostnames on an internal
Docker network, not the real services.

## Result

### Sidecar behaviour (`run.sh`)

| Check                                                                                | Result                                                                                                       |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `curl` to the github.ibm.com API, placeholder as `token`, `Bearer` or Basic password | ✅ upstream receives the real token                                                                          |
| `curl` to the API with no credentials                                                | ✅ passed through, no token added (401)                                                                      |
| `curl` with a token that isn't the placeholder                                       | ✅ passed through unchanged (401)                                                                            |
| `curl` with Artifactory's placeholder sent to github.ibm.com                         | ✅ passed through unchanged (401)                                                                            |
| `curl` that sets the sidecar's internal marker header itself                         | ✅ marker removed, no token added (401)                                                                      |
| `git clone` and `git push` over HTTPS (netrc with placeholders)                      | ✅ git asks without credentials, gets 401, retries with the placeholder                                      |
| HTTP/2 between client and sidecar                                                    | ✅                                                                                                           |
| Host that isn't intercepted (`other.example.com`)                                    | ✅ receives exactly what the client sent (the placeholder), certificate from the real CA                     |
| DNS in the dev container                                                             | ✅ Docker's embedded DNS (`127.0.0.11`), through the holder's network                                        |
| Rotation: new token delivered with `docker exec`                                     | ✅ effective within a second; the dev container is untouched                                                 |
| Sidecar stopped                                                                      | ✅ port 443 refused (fails closed)                                                                           |
| Sidecar restarted                                                                    | ✅ port 443 refused until the tokens are delivered again, then works; the dev container keeps running        |
| Dev container (root) flushes the redirect rules                                      | ✅ refused, no `NET_ADMIN`                                                                                   |
| Dev container reaches an Envoy admin interface                                       | ✅ none exists                                                                                               |
| Real token anywhere in the dev container's files or process environments             | ✅ none found                                                                                                |
| Dev container skips the proxy (upstream IP, no SNI)                                  | ✅ passed through with no credential, upstream answers 401                                                   |
| A neighbour on the same Docker network connects to the holder's address, port 15001  | ✅ refused: Envoy listens on loopback only (on all interfaces it got `HTTP 200` with this workspace's token) |

### Clients (`run.sh`, `clients.sh`)

Each tool trusts certificates its own way. "CA in the system store" means
`update-ca-certificates` (Debian, Ubuntu) or `update-ca-trust` (EL).

| Client                             | Credential (placeholder)                     | CA in the system store is enough                         | Otherwise                                                                   |
| ---------------------------------- | -------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------- |
| git 2.56, curl 8.23                | netrc, header                                | ✅                                                       |                                                                             |
| pip 26.2 (Python 3.13)             | password in the index URL                    | ✅                                                       |                                                                             |
| Python `urllib`                    | header                                       | ✅ (strict checks, see findings)                         |                                                                             |
| dnf (AlmaLinux 8.10)               | `password=` in the `.repo` file              | ✅                                                       |                                                                             |
| `gh` 2.46                          | `GH_ENTERPRISE_TOKEN`                        | ✅                                                       | `gh` refuses to run without a token, so it needs the placeholder            |
| `jf` 2.135                         | `--access-token`, or `--user` + `--password` | ✅                                                       | warns that the token isn't a JWT ("probably a reference token"), then works |
| Node 26 `fetch`, npm 11.20         | `_authToken` in `.npmrc`                     | ❌ bundled CAs only                                      | `NODE_EXTRA_CA_CERTS`, or `node --use-system-ca`                            |
| Maven 3.9, Gradle 9.8 (Temurin 21) | `settings.xml` / `credentials {}`            | ❌ Java's own `cacerts`                                  | `keytool -importcert -cacerts`                                              |
| conda 26.9 (Miniforge)             | password in the channel URL                  | ❌ its own `certifi`; `ssl_verify: truststore` fails too | `ssl_verify:` a bundle that includes the CA                                 |

Maven and Gradle first ask without credentials, get 401, and retry with the
placeholder, like git. pip and npm follow the absolute download URLs in
Artifactory-style metadata.

### Name constraints (`run.sh`, `clients.sh`)

The Silicon Harbor CA has two levels (see "How it works"). The intermediate
may only vouch for the intercepted hosts. A separate server presents a
certificate for `rogue.example.com` signed by that intermediate, standing in
for a leaked key. It isn't intercepted, so each client sees it directly.

| Client                                          | github.ibm.com (intercepted) | rogue.example.com                            |
| ----------------------------------------------- | ---------------------------- | -------------------------------------------- |
| curl (OpenSSL)                                  | ✅ accepted                  | ✅ rejected: permitted subtree violation     |
| Python `urllib`                                 | ✅ accepted                  | ✅ rejected: permitted subtree violation     |
| Node (`NODE_EXTRA_CA_CERTS`, `--use-system-ca`) | ✅ accepted                  | ✅ rejected: permitted subtree violation     |
| `gh`, `jf` (Go)                                 | ✅ accepted                  | ✅ rejected: not permitted by any constraint |
| Java 21 (Maven and Gradle images)               | ✅ accepted                  | ✅ rejected: name constraints check failed   |

With the constraint on the root only, Java accepted the rogue certificate.
The others rejected it either way.

### Devsy's own credential proxy (`devsy-proxy.sh`)

The fork implements the sidecar as `devsy workspace up --credential-proxy` (see the
[plan](../credential-sidecar-plan.md)). `devsy-proxy.sh` runs a development build of it
against the same fakes, with nothing started by hand. Two workspaces: one from a local folder,
one cloned into a volume from a test-only git host (`git.devsy.test`). The proxy configuration
names a repository network (standing in for `electric-vapor-network`) and a host name ending in
`ibm.com`; the local folder's `runArgs` and `appPort` set the namespace's options anyway. All
33 checks pass:

- Devsy starts the holder on the configured network with the configured host name, then the
  proxy and the redirect. The dev container joins the holder: its host name is the
  configured one, and names on the repository network resolve.
- Devsy ignores `appPort` and the `runArgs` that set the namespace (`--network`,
  `--hostname`, `-p`, `--dns`) with a warning; the dev container starts, and `--init` still
  applies.
- git and curl with placeholders get the real token; requests without one pass unchanged; no
  real token anywhere in the workspace. A neighbour can't reach the proxy.
- `credential sync` applies a rotated token. A proxy restarted outside Devsy reports
  `waiting` until `sync`. Stop and start keep the same dev container. Delete removes holder
  and proxy.
- The volume clone goes through the workspace's proxy (the fake sees it come from the
  holder's address, with the token swapped in). Before it, the host reads the repository
  itself with its own git credentials, to find project secrets.

### Devsy (`devsy.sh`)

A real `devsy workspace up` (v1.27.1-phw.10, Docker provider), with the
holder, sidecar and redirect started beforehand in place of Devsy:

| Check                                                                                    | Result                                                      |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `runArgs: ["--network=container:<holder>"]`                                              | ✅ accepted; the dev container joins the holder's namespace |
| Devsy secrets deliver the placeholder and the CA certificate as files in `/run/secrets`  | ✅                                                          |
| `onSecretsChangedCommand` trusts the CA (`sudo update-ca-certificates`) and writes netrc | ✅ recorded in the setup history                            |
| `git clone` and `git push` inside the workspace, over Devsy's SSH tunnel                 | ✅ through the sidecar                                      |
| Credential forwarding off (`SSH_INJECT_GIT_CREDENTIALS=false` and siblings)              | ✅ no credential helper in the container                    |
| Real token anywhere in the workspace                                                     | ✅ none found                                               |
| `workspace stop` and `up` while the holder and sidecar keep running                      | ✅ works again                                              |

## How it works

```text
            shared network namespace (owned by a holder container)
 ┌───────────────────────────────────────────────────────────────────────┐
 │  dev container                  Envoy sidecar (uid 101)                │
 │  placeholders, SH root cert     real tokens (tmpfs), host certs + keys │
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

1. **The Silicon Harbor CA** has two levels. The root signs one intermediate,
   then its key is deleted. The intermediate carries the name constraints
   (github.ibm.com and the Artifactory hosts) and issues the sidecar's host
   certificates. Containers trust the root. No key exists that could sign for
   another host.
1. A **holder container** (`sleep infinity`, like a Kubernetes pause
   container) owns the network namespace. It is the one attached to the shared
   user-defined bridge network, so the namespace uses Docker's embedded DNS.
1. **Envoy** joins the holder's namespace and runs as uid 101. It has no admin
   interface. Its token directory is a `tmpfs`. It waits there until both
   tokens have arrived, then starts.
1. **Silicon Harbor delivers the tokens** (`set-secret.sh`). The full header
   value, for example `Basic base64(user:token)` for github.ibm.com or
   `Bearer token` for Artifactory, goes on stdin through `docker exec` into
   the tmpfs. A rename makes Envoy load it. The token is never on a command
   line or a disk, and delivery doesn't depend on the host's file system.
1. A short-lived **init container** with `NET_ADMIN` adds a NAT rule: outbound
   TCP 443 goes to Envoy's port 15001, except Envoy's own traffic (uid 101) and
   loopback.
1. The **dev container** joins the same namespace without `NET_ADMIN`.
1. **Envoy** (see `envoy.yaml`):
   - Listener filters `original_dst` and `tls_inspector` recover the original
     destination and read the SNI.
   - One filter chain per intercepted host terminates TLS with a certificate
     from the intermediate, and sends the intermediate along.
   - `swap.lua` first removes any `x-sh-swap` header the client sent. It then
     decodes `Authorization` (`Bearer`, `token`, or the password in `Basic`).
     If that equals the host's placeholder, taken from the route's metadata, it
     adds `x-sh-swap: 1`.
   - `credential_injector` is wrapped in an `ExtensionWithMatcher` and skipped
     unless `x-sh-swap: 1` is present. When it runs, it replaces
     `Authorization` (`overwrite: true`) with the delivered value. The route
     removes `x-sh-swap` before the request goes upstream.
   - The upstream cluster for each host is fixed by name, uses TLS, and checks
     the hostname in the certificate. The client's destination IP doesn't
     matter for these hosts.
   - The default filter chain is `tcp_proxy` to an `ORIGINAL_DST` cluster.
     Other hosts aren't decrypted.
1. **The dev container** gets the placeholders and the root certificate as Devsy
   secrets. Its `onSecretsChangedCommand` adds the CA to the trust stores and
   writes netrc and similar files, as it does with real tokens today.

## Findings

- **Only the placeholder is swapped.** Whether a request carries a credential
  stays the client's choice. Requests without one, or with any other value,
  reach the upstream exactly as sent.
- **The secrets layer carries over.** Providers, Devsy secrets and
  `onSecretsChangedCommand` stay as they are. Placeholders and the CA
  certificate replace the real tokens as secret values. The real tokens go to
  the sidecar instead.
- **`credential_injector` alone always injects.** It has no condition. A route
  can't turn on a filter that is off by default when the route's config for
  it is empty (Envoy 1.39.6 rejects the config). `ExtensionWithMatcher` with a
  header match is the way to make the filter conditional.
- **Trust is per tool.** The system store covers git, curl, pip, Python,
  dnf, `gh` and `jf`. Node and npm, Java and conda each need their own setting
  (see the client table). The container's hook can apply all of them:
  `NODE_EXTRA_CA_CERTS`, `keytool -importcert -cacerts`, and conda's
  `ssl_verify`.
- **Name constraints belong on an intermediate.** Java ignores them on a
  trusted root; every client tested enforces them on an intermediate. With the
  root's key deleted after signing the intermediate, a leaked key can't vouch
  for any other host. Changing the intercepted hosts means a new root.
- **The CA must be well-formed.** Python 3.13 verifies strictly and rejected a
  CA without `keyUsage`. The CA needs `basicConstraints=critical,CA:TRUE` and
  `keyUsage=critical,keyCertSign,cRLSign`. Leaf certificates need
  `authorityKeyIdentifier` and `subjectKeyIdentifier`. pip, which uses the
  system trust store, accepted the CA either way.
- **Don't let the sidecar own the namespace.** With Envoy as the owner, a
  restart rebuilt the namespace, which wiped the redirect rules and would cut
  off any container that had joined it. A holder container avoids that.
- **The shared network moves to the holder.** The holder attaches to the
  user-defined bridge network that dev containers already use for Docker's
  embedded DNS, and the dev container gets `--network container:<holder>`.
  Name resolution in the dev container and in Envoy follows Docker's DNS, so
  changes on the host, such as a VPN's DNS servers, still apply. Docker
  rejects published ports and `--hostname` together with
  `--network container:`, so those settings belong to the holder as well. A
  container that joins the holder takes over its host name (`hostname`,
  `/etc/hostname`, `/etc/hosts`) and its `--add-host` entries (Docker 29.9).
- **Tokens are delivered with `docker exec`, into a tmpfs.** The sidecar holds
  no token after a restart and keeps port 443 closed until Silicon Harbor
  delivers them again. So Silicon Harbor must deliver on every sidecar start,
  not only when a token changes.
- **Devsy's own credential forwarding has to be off.** With
  `SSH_INJECT_GIT_CREDENTIALS` on, Devsy installs a git credential helper that
  asks the host, which would put host tokens back into the container.
  `SSH_INJECT_GITHUB_CREDENTIALS`, `SSH_INJECT_DOCKER_CREDENTIALS` and
  `GIT_SSH_SIGNATURE_FORWARDING` were off too.
- **Listen on loopback only.** With Envoy on all interfaces, any container on the same
  Docker network could connect to the holder's address and have this workspace's token
  swapped in. The placeholder is public, so it offers no protection. On `127.0.0.1` the
  redirect still works (it sends local traffic to loopback) and neighbours are refused.
- **No admin interface.** Envoy's admin interface would listen inside the
  shared namespace, where the dev container can reach it.
- **The client can't choose where the token goes.** Requests with an
  intercepted SNI always go to that host's cluster. Requests without SNI, or
  with another SNI, pass through without a credential.

## Not covered

- **The real services** (not reachable from the test machine):
  - Does github.ibm.com accept the `gh` OAuth token as a Basic password for
    both git and the REST API? Otherwise the sidecar needs a Bearer value for
    `/api/`.
  - Does Artifactory accept Bearer for pip, npm, Maven, conda and RPM
    repositories?
- **Rancher Desktop** (Docker engine) was not run. Everything the sidecar
  needs happens inside Rancher Desktop's Linux VM: the namespaces, the
  iptables rule, Envoy, and `docker exec`. What could differ is the VM's
  kernel and its file sharing:
  - Windows: dockerd runs in a WSL2 distribution on Microsoft's WSL2 kernel
    (6.18, `config-wsl` and `config-wsl-arm64`).
  - macOS: dockerd runs in a Lima VM booting `alpine-lima` (Alpine 3.24.1,
    kernel flavour `virt`, x86_64 and aarch64).
  - Both kernels build what the redirect rule needs as modules: `REDIRECT`,
    the `owner` match, and the nftables compatibility layer (`NFT_COMPAT`)
    that the container's `iptables` uses. Envoy's `SO_ORIGINAL_DST` comes
    with NAT. In Alpine's minimal configs some of these come in through
    `select` (for example `IP_NF_TARGET_REDIRECT` selects the generic
    `REDIRECT` target). This is read from the published configs, not run.
  - Both share host folders into the VM (9p on WSL2; virtiofs or
    reverse-sshfs on Lima), where file-change events from the host usually
    don't arrive. Token delivery with `docker exec` doesn't depend on them.
    The certificates are read once at start and are fine on a bind mount.
  - Apple Silicon needs arm64 images. Envoy, the javascript-node image and
    the Python image have them.
- **Port 80:** not intercepted. Plain HTTP to these hosts goes out without
  credentials.
- **Devsy:**
  - Here a script started the holder, the sidecar and the init container, and
    `devcontainer.json` named the holder in `runArgs`. In the product, Devsy
    or Silicon Harbor would start them and set the network.
  - Remote Docker hosts: `docker exec` delivery works over any Docker
    connection, but this was only run locally.
- **Nested containers:** out of scope. By default dev containers are isolated
  and run no containers of their own. A Docker socket in the dev container
  would give access to the sidecar, and so to the tokens, in any design.

## Reproduce

```sh
cd docs/developer/spikes/credential-sidecar
./run.sh [workdir]                    # sidecar behaviour, git, curl, Node, pip
./clients.sh [workdir]                # Maven, Gradle, npm, conda, dnf, gh, jf
./devsy.sh <devsy binary> [workdir]   # a real devsy workspace up
./devsy-proxy.sh <devsy binary> <dir with devsy-linux-amd64> [workdir]   # Devsy's --credential-proxy
```

They need Docker, `openssl` and `python3`, and pull missing images.
`clients.sh` also needs internet while preparing: it builds an RPM repository,
an image with `gh` and `jf` from their signed apt repositories, and Maven's
plugin cache. The checks themselves run on an internal network.

`devsy.sh` uses its own temporary `DEVSY_HOME`, a file-backed secret store,
and no SSH config changes. It turns off credential and agent forwarding, and
deletes the workspace at the end. Each script removes its containers,
networks and volumes. Pulled images stay, including Devsy's helper image
`busybox:latest`.

| File                                      | Role                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------- |
| `lib.sh`                                  | shared setup: certificates, packages, upstream, holder, sidecar, redirect     |
| `run.sh`, `clients.sh`, `devsy.sh`        | the three suites                                                              |
| `envoy.yaml`                              | the sidecar                                                                   |
| `swap.lua`                                | marks requests that carry the host's placeholder                              |
| `redirect.sh`                             | the init container's iptables rules                                           |
| `set-secret.sh`                           | delivers a token the way Silicon Harbor would                                 |
| `client/`                                 | the checks run inside each client container                                   |
| `workspace/`                              | the Devsy workspace, with its `onSecretsChangedCommand`                       |
| `devsy-proxy.sh`, `workspace-proxy/`      | Devsy's own credential proxy, end to end, and its workspace                   |
| `upstream/server.py`, `upstream/start.sh` | fake github.ibm.com, Artifactory, `other.example.com` and `rogue.example.com` |
| `make_packages.py`, `build-rpm.sh`        | the PyPI, Maven, npm, conda and RPM packages the fake Artifactory serves      |
| `tools.Dockerfile`                        | the dev image plus `gh` and `jf`                                              |
