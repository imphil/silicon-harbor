# Plan: credential sidecar

Status: plan, 2026-12-03. Basis: [the spike](spikes/credential-sidecar.md).

## Goal

Dev containers never hold a real token for github.ibm.com or Artifactory. They hold placeholders. A sidecar
next to each dev container replaces a placeholder with that environment's real token on the way out, and leaves
every other request and every other host alone. Different environments can get different credentials.

Targets: Docker CE on Linux; Rancher Desktop (Docker engine) on Windows (WSL2) and macOS (Lima), including x86 dev
containers on Apple Silicon. Local Docker only; remote machines later.

## Decisions

| Topic                             | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who runs the sidecar              | Devsy (fork). It starts, stops and removes the sidecar with the workspace and wires up the network. Silicon Harbor decides what is intercepted and supplies tokens.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| How many                          | One per workspace: a holder container that owns the network namespace, the Envoy sidecar, and a short-lived redirect container. Each sidecar holds only its workspace's tokens, and only that workspace can reach it.                                                                                                                                                                                                                                                                                                                                                                    |
| Interception                      | Only github.ibm.com, eu.artifactory.swg-devops.com and na.artifactory.swg-devops.com (TCP 443, by TLS server name). Everything else is passed through untouched, with the server's own certificate.                                                                                                                                                                                                                                                                                                                                                                                      |
| Swap rule                         | Only a request whose `Authorization` carries the host's placeholder (`Bearer`, `token`, or the Basic password) gets the real value. Requests without it pass unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Placeholders                      | Fixed constants that Silicon Harbor publishes, one per provider and the same for every user (for example `sh_placeholder_github_ibm_com`). Artifactory's is JWT-shaped, with the placeholder in the signature part (as nono does), so `jf` accepts it as a token. They aren't secret: with a sidecar per container, a placeholder is worthless outside its container. During the transition they are still delivered in `/run/secrets` under today's names, where the current base images build their tool configuration from them. Later, repositories can bake them into their images. |
| CA                                | One per installation, created by Silicon Harbor, in two levels. The root signs one intermediate and its key is then deleted. The intermediate is name-constrained to the intercepted hosts and issues the sidecars' host certificates; its key never leaves the host. Containers trust the root, delivered as a Devsy secret. No key exists that could vouch for another host: curl, Python, Node, Go and Java all reject a certificate for another host from the intermediate. Java ignores constraints on a root, hence the intermediate.                                              |
| Token delivery                    | Silicon Harbor keeps the real header values as Devsy secrets on the host (OS password store). Devsy writes them into the sidecar's tmpfs with `docker exec`: whenever it starts the sidecar, and on `devsy workspace credential sync` after a renewal. Tokens never touch a disk in the VM, a command line, or a file shared between host and VM.                                                                                                                                                                                                                                        |
| Artifactory tokens                | Per workspace, minted from the parent token on the host. Lifetime is a setting, default 30 minutes, renewed at half-life. Old tokens aren't revoked early, so requests in flight don't need coordination. A workspace's tokens are revoked when it is deleted.                                                                                                                                                                                                                                                                                                                           |
| github.ibm.com token              | gh's token, the same for every workspace; GitHub can't issue short-lived tokens for it. Delivered when it changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Platforms                         | Holder, sidecar and redirect run native to the Docker engine (`docker info`'s architecture, `--platform linux/<arch>`). The dev container keeps the platform its configuration asks for, so an x86 dev container runs under Rosetta next to an arm64 sidecar.                                                                                                                                                                                                                                                                                                                            |
| When Silicon Harbor isn't running | A running sidecar keeps working until its Artifactory token expires (at most the lifetime). After a sidecar restart, port 443 stays closed until Silicon Harbor delivers tokens.                                                                                                                                                                                                                                                                                                                                                                                                         |
| Devsy's own forwarding            | Off inside dev containers: Git credentials, GitHub CLI, Docker credentials. They would put host tokens back into the container.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Components and who owns them

```text
Silicon Harbor (host)                         Devsy (fork)                        Docker
───────────────────────────                   ──────────────────────────          ──────────────────────────────
CA (key in the OS password store)  ── proxy config (secret) ──▶  renders Envoy config,   holder ── on the shared network
host certificates, placeholders                                   creates and starts      sidecar ── Envoy, tmpfs tokens
per-workspace tokens (secrets)     ── devsy workspace credential sync ─▶ docker exec ──▶  redirect (once per namespace)
schedule: renew, deliver                                                                  dev container ── container:<holder>
placeholders, CA, w3id, marker     ── --secret … (as today) ─────────────────────────▶   /run/secrets, onSecretsChangedCommand
```

## Work packages

### 1. Sidecar image (fork repository, released with Devsy)

Released in v1.27.1-phw.11 (`pkg/credentialproxy/image` in the fork).

- One image for all three roles. Contents: a pinned Envoy (1.39.6), `iptables` (nft), `swap.lua`, and an
  entrypoint with three modes:
  - `holder`: sleeps.
  - `proxy`: waits until Devsy has written its configuration into its tmpfs (a `ready` file comes last), then
    runs Envoy.
  - `redirect`: applies the NAT rule if it isn't there yet.
- Envoy listens on `127.0.0.1` only, so other containers on the same Docker network can't use the workspace's
  credentials. No admin interface. Envoy runs as uid 101; the redirect rule exempts that uid and loopback.
- Upstream verification uses the image's CA bundle plus the configuration's `upstreamCAs`.
- Tagged by the hash of its files, like the volume bootstrap image. The release workflow publishes it for amd64
  and arm64 to `ghcr.io/<owner>/devsy-credential-proxy:<tag>`. Devsy pulls it for the engine's architecture, or
  builds it locally when it isn't published.

### 2. Devsy: workspace credential proxy (phw.11)

Released in v1.27.1-phw.11. End-to-end test:
`docs/developer/spikes/credential-sidecar/devsy-proxy.sh`.

- **Input:** `devsy workspace up --credential-proxy <secret name>`, Docker provider only. The secret holds a JSON
  configuration: the CA root, and for each host its name, placeholder, certificate chain and key, and the name of
  the secret with its `Authorization` value. Optional: `upstreamCAs`, `network` and `hostname`. A secret,
  because it contains private keys. Silicon Harbor sets `network` to `electric-vapor-network` and a `hostname`
  ending in `ibm.com`.
- **Before the agent runs,** the CLI reads the configuration and credentials and starts:
  - the holder (`devsy-<id>-holder`) on the configured network (`devsy-credential-proxy` if none; a user-defined
    bridge, so Docker's embedded DNS), with the configured host name. Devsy creates the network if it's missing;
  - the proxy (`devsy-<id>-proxy`), then writes the rendered Envoy configuration, certificates and credentials into
    its tmpfs with `docker exec`;
  - the redirect.

  The agent gets only the holder's container ID, the CA and the placeholders (`CLIOptions.CredentialProxy`).
- **Network and host name:** the dev container runs with `--network container:<holder>` and takes over the
  holder's network, host name (`hostname`, `/etc/hostname`, `/etc/hosts`) and DNS settings. They come from the
  proxy configuration, not from `runArgs`: the holder starts before `devcontainer.json` is read when Devsy clones
  into a volume. Options of `devcontainer.json` that Docker refuses in that mode are ignored with a warning, so
  dev containers written without the proxy in mind still start: `appPort`, and in `runArgs` `--network`,
  `--network-alias`, `--hostname`, `-p`, `-P`, `--expose`, `--dns*`, `--add-host`, `--mac-address`, `--ip*`,
  `--link*`. All other `runArgs` apply. Compose configurations are errors.
- **Lifecycle:**
  - `up` starts holder, proxy and redirect (creating what's missing), then the dev container.
  - A changed `network` or `hostname` recreates the holder, the proxy and the dev container: a namespace's first
    network and host name are fixed.
  - Any other change to the configuration, or a new image, recreates only the proxy.
  - Adding or removing the proxy, or a new holder, recreates the dev container (a label records the holder's ID).
  - `stop` stops the proxy and the holder after the dev container; `delete` removes them.
- **Tokens:** written by the CLI on every `up`. `devsy workspace credential sync <workspace> --credential-proxy
  <secret>` writes them into the running proxy; Silicon Harbor calls it after a renewal. A proxy that restarted
  outside Devsy waits for its configuration; `sync` writes everything again. Values travel on stdin, never on a
  command line.
- **Status:** `devsy workspace credential status <workspace>`: missing, stopped, waiting (running but without its
  configuration) or running. The proxy logs host, method, path without query, status, and whether it swapped.
- **Volume clone through the proxy:** the bootstrap container joins the holder's namespace, trusts the CA, and
  gets a netrc with the placeholders. git reads netrc, the proxy swaps. This works whatever the user's credential
  forwarding settings are.
  - Before the clone, the host still reads the repository itself, with its own git credentials, to find project
    secrets (`InspectRemote`). That is host-side, as today.
- **Platform:** holder, proxy and redirect use the engine's architecture (`docker version`'s server
  architecture); the dev container keeps its own platform.
- **Tests:** unit tests (configuration, Envoy rendering, run-argument split, container lifecycle against a fake
  Docker, driver run arguments); `devsy-proxy.sh` end to end, against real containers.

### 3. Silicon Harbor: CA, placeholders, configuration

- `ca.ts`:
  - Creates the CA once, in two levels, all EC P-256.
    - Root: `basicConstraints` CA, `keyUsage` keyCertSign/cRLSign, the name constraints too.
    - Intermediate: `basicConstraints` CA with `pathlen:0`, the same `keyUsage`, critical `nameConstraints`
      permitting the intercepted hosts.
    - The root's key is used once, for the intermediate, and never stored.
  - Uses `@peculiar/x509` (with `@peculiar/asn1-x509` for the constraint), because Node can't create
    certificates.
  - The intermediate's key is kept as a Devsy secret that is never mounted, like the Artifactory parent token.
  - When the intercepted hosts change, or the intermediate nears its expiry, it makes a new root and
    intermediate. Containers get the new root through the secrets layer.
  - Root and intermediate lifetime: long (for example 10 years), because a new root needs a quiet `up` of every
    environment.
- Host certificates for the intercepted hosts, issued from the intermediate, sent with the intermediate,
  renewed well before they expire (for example 90-day certificates, renewed at 30 days).
- Placeholders: constants in the code, one per provider, published in the user documentation. Changing one
  breaks images that baked it in, so they don't change.
- Devsy secrets mounted into `/run/secrets`:
  - `ARTIFACTORY_TOKEN` and `GITHUB_IBM_COM_TOKEN`: the placeholders, under today's names. The current base
    images build netrc, the JFrog CLI configuration and the rest from these files; they keep doing so and now
    write placeholders. Kept for the transition, until the base images bake the placeholders in.
  - `SILICON_HARBOR_CA`: the root certificate (new);
  - `IBM_USER`: the w3id;
  - `SILICON_HARBOR`: the marker.
- Every value is the same for all environments of an installation, so a `/run/secrets` volume shared between
  containers keeps working.
- The proxy configuration secret, built from the providers: each provider names its hosts, its placeholder, and
  how its header is formed. The header format is a per-provider setting (Bearer or Basic with user), so the
  real-service checks below only change configuration.
- Every `up` gets `--credential-proxy` and the secret flags.
- Context options turn Devsy's forwarding off: `SSH_INJECT_GIT_CREDENTIALS`, `SSH_INJECT_GITHUB_CREDENTIALS`,
  `SSH_INJECT_DOCKER_CREDENTIALS`. This replaces `ensureProvider` turning GitHub CLI forwarding on.

### 4. Silicon Harbor: tokens and delivery

- **Artifactory:** a token per workspace (`silicon-harbor:<computerId>:<workspace>`) from the parent token, with
  the configured lifetime. The parent token is renewed as today. On workspace delete, revoke that workspace's
  tokens. "Remove" revokes everything, as today.
- **Schedule:** one loop replaces today's hourly renewal.
  - Every minute, renew what is due for each running workspace. Deliver to a sidecar when one of its values
    changed, or when its status says it is waiting for tokens.
  - Also right after each `up`, at app start, and when the computer wakes up.
  - Delivery is idempotent, so a sidecar that restarted without Silicon Harbor gets its tokens within a minute
    of Silicon Harbor running.
- **github.ibm.com:** deliver gh's token to every running sidecar when it changes, or on sign-out remove it (the
  sidecar then has none and passes placeholders through, which github.ibm.com rejects).
- **Quiet `up`** stays for changes to mounted secrets (a new CA root, a changed w3id), which are now rare.
- **Errors:** a failing renewal or delivery shows in the Credentials pane and the environment's status; it never
  fails an `up`.

### 5. UI and documentation

- **Credentials pane:**
  - explains placeholders and the sidecar;
  - shows per-environment delivery status;
  - setting for the Artifactory token lifetime;
  - "Renew now" renews all workspaces.
- **Environment details:** "Credentials: sidecar running / waiting for tokens / stopped".
- **Docs:**
  - `user/repositories.md`:
    - the placeholder constants, and image snippets that bake them into netrc, `.npmrc`, `pip.conf`, conda,
      Maven `settings.xml`, `gh` and `jf` configuration;
    - `/run/secrets/SILICON_HARBOR_CA`, and a reference `secrets-changed.sh` that trusts it in every store tools
      use: system, Java `cacerts`, `NODE_EXTRA_CA_CERTS`, conda `ssl_verify`. This is the only runtime step left
      for repositories, because the CA differs per installation.
    - Hooks can now use Git and gh in every phase, including `postAttachCommand`, since nothing depends on an
      open connection to the host.
  - `user/credentials.md`, `developer/credentials.md`, `devsy/fork.md`: rewritten for the sidecar.
- **Repositories (electric-vapor):**
  - Now: add trusting the CA (from the reference script) to the base images. Their existing machinery builds
    netrc and the JFrog CLI configuration from the placeholder files unchanged.
  - Later: bake the placeholders into the images, then drop that machinery and the token files.

## Order

1. Real-environment checks (below). They run in parallel, and only change configuration.
2. Sidecar image and Devsy credential proxy → fork release phw.11.
3. Silicon Harbor CA, placeholder constants and configuration; Devsy forwarding off.
4. Per-workspace tokens, schedule and delivery.
5. UI and documentation; reference script; electric-vapor adoption.
6. Tests across the platform matrix.

Steps 2 and 3 can run in parallel, one per developer. Step 3 needs phw.11 only for its end-to-end test.

## Testing

| Level                 | What                                                                                                                                                        | Where                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Unit (Silicon Harbor) | CA and host certificates (constraints, extensions, validity), placeholders, proxy configuration, schedule with a fake clock, delivery, revocation on delete | CI                                    |
| Unit (Devsy)          | Run-argument rewrite, configuration rendering, lifecycle order                                                                                              | fork CI                               |
| End to end            | The spike's three suites against the real sidecar image: sidecar behaviour, clients, Devsy                                                                  | fork CI and Silicon Harbor CI (Linux) |
| Manual                | Rancher Desktop on Windows; Apple Silicon with an x86 dev container; real github.ibm.com and Artifactory                                                    | release checklist                     |

## Checks that need real environments

- github.ibm.com: does it take gh's token as a Basic password for both git and the REST API, or does the API
  need `token`/Bearer? This decides the header format per path.
- Artifactory (eu and na): Bearer with a per-workspace access token for pip, npm, Maven, conda, RPM and `jf`?
  Basic with the user's w3id?
- Do github.ibm.com and Artifactory present publicly trusted certificates, or an IBM CA the sidecar must trust?
- Artifactory: limits or audit noise from minting a token per workspace every 15 minutes.
- Rancher Desktop: `run.sh` on Windows (WSL2) and on an Arm Mac with an x86 dev container.

## Open questions

- Should Artifactory tokens still be issued per workspace when the lifetime is long (for example a user who
  sets 7 days), or fall back to one shared token?
- Port 80 isn't intercepted. Plain HTTP to these hosts goes out without credentials. Leave it?

## Out of scope

Remote Docker hosts; nested containers (a Docker socket in the dev container would expose the sidecar);
Podman and Docker Desktop; credentials for hosts other than github.ibm.com and Artifactory.
