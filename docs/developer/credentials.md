# Credentials: internals

How Silicon Harbor gets, renews and delivers credentials. What users see and do is in
[](../user/credentials.md); what repositories get is in [](../user/repositories.md).

Settings › Credentials shows the sign-ins environments use and whether they work.
Code: `src/main/credentials/` (main process), `CredentialsPane.svelte` (renderer).

## Credential sidecars

Environments hold placeholders, never tokens. Devsy (fork, phw.11) runs a credential sidecar per environment
(`devsy workspace up --credential-proxy <secret>`): a holder container that owns the network namespace the dev
container joins, an Envoy proxy that terminates TLS for github.ibm.com, both Artifactory hosts and IBM's LiteLLM
gateway and swaps the placeholder in `Authorization` for the environment's real header, and a redirect rule for
outbound TCP 443. Design
and Devsy's side: [](credential-sidecar-plan.md); measurements: [](spikes/credential-sidecar.md).

| Module            | Role                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| `placeholders.ts` | The published placeholders (constants; never change them).                                               |
| `litellm.ts`      | The LiteLLM key for Claude Code: check, store, the variables every environment gets.                     |
| `proxy-config.ts` | Intercepted hosts per provider, header format per provider, network, host name, Devsy's config format.   |
| `ca.ts`           | The CA (root and name-constrained intermediate) and the sidecars' host certificate.                      |
| `sidecar.ts`      | `Sidecars`: keeps CA, configurations and tokens in Devsy's store; delivers to running sidecars.          |
| `service.ts`      | `CredentialService`: the schedule, `up` credentials, events (sign-in, setup, delete), status for the UI. |

### CA

`createCa` makes a root and an intermediate, EC P-256, ten years. Both carry critical `basicConstraints` (the
intermediate with `pathlen:0`), `keyUsage` keyCertSign/cRLSign, and critical `nameConstraints`: DNS subtrees for
the intercepted hosts permitted, all IPv4 and IPv6 addresses excluded. The root's key signs the intermediate and is
then dropped. Java ignores constraints on a trust anchor but enforces them on the intermediate. The certificates
are built with `@peculiar/asn1-x509` (ASN.1 structures) and signed with Node's crypto.

`issueHostCertificate` makes one certificate for all intercepted hosts (90 days, sent with the intermediate). A
new host certificate is issued when under 30 days are left or the CA changed; a new CA when the hosts change or
under a year is left. Verified with OpenSSL (`-x509_strict`), Python 3.13 (`VERIFY_X509_STRICT`, and
`cryptography`'s verifier), Node, Go and Java: all accept the host certificate and reject one the intermediate
issued for another host.

### Devsy secrets

| Secret                       | Content                                                                         | Mounted as (`/run/secrets/…`) |
| ---------------------------- | ------------------------------------------------------------------------------- | ----------------------------- |
| `SH_PROXY_CA`                | JSON: root, intermediate, its key, hosts                                        | –                             |
| `SH_PROXY_HOST`              | JSON: host certificate chain and key                                            | –                             |
| `SH_CA`                      | the root                                                                        | `EXTRA_CA_CERTS`              |
| `SH_PROXY_WS_<ID>`           | the environment's sidecar configuration (Devsy's format, includes the host key) | –                             |
| `SH_GITHUB_AUTH`             | `Basic base64(<login>:<gh token>)`, or `Bearer <placeholder>` when signed out   | –                             |
| `SH_ARTIFACTORY_WS_<ID>`     | `Bearer <environment's token>`, or `Bearer <placeholder>` when not set up       | –                             |
| `SH_ARTIFACTORY_PARENT`      | the parent token                                                                | –                             |
| `SH_LITELLM_AUTH`            | `Bearer <LiteLLM key>`, or `Bearer <placeholder>` without a key                 | –                             |
| `SH_PLACEHOLDER_GITHUB`      | the github.ibm.com placeholder (while signed in)                                | `GITHUB_IBM_COM_TOKEN`        |
| `SH_PLACEHOLDER_ARTIFACTORY` | the Artifactory placeholder (while set up)                                      | `ARTIFACTORY_TOKEN`           |
| `SH_IBM_USER`                | the w3id                                                                        | `IBM_USER`                    |
| `SH_MANAGED`                 | `yes`; always mounted, last                                                     | `CREDENTIALS_MANAGED`         |

`<ID>` is the workspace id in upper case with `_` for `-` (ids are `[0-9a-z-]`, so this is unambiguous).

- Every intercepted host stays in the configuration, also without a token: the provider then gets its own
  placeholder as header value, which the service rejects as it would the passed-through placeholder. So a sign-in,
  sign-out or Artifactory setup only changes credential values (a `credential sync`), never the configuration.
- The configuration names the host name (`<workspace id>.silicon-harbor.ibm.com`, shortened to Linux's 64 bytes),
  which Devsy gives the holder. It names no network: the holder joins Devsy's own `devsy-credential-proxy`, which
  Devsy creates and labels (tests pass their own). Until December 2026 it was `electric-vapor-network`, shared with
  the legacy setup.
- The proxy configuration is about 5 KB. Windows Credential Manager takes at most 2560 bytes per entry and macOS
  about 2000 (go-keyring); Devsy's keyring backend stores longer values in chunks (fork, phw.12).
- Values reach Devsy through `devsy secret set NAME --stdin`, never a command line. The keychain entry is not
  separate per Devsy home, hence the `SH_` prefix.
- Before the sidecars, `SH_ARTIFACTORY_TOKEN` (a 7-day token shared by all environments) and
  `SH_GITHUB_IBM_COM_TOKEN` (gh's token) were mounted. Silicon Harbor deletes both secrets; the shared token is not
  revoked, so environments started before keep working until it expires or they restart.

### Delivery

| When                                                                       | What                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every `up` (create, start, rebuild, quiet)                                 | `Sidecars.prepare`: CA and host certificate current, the environment's token renewed if due, its configuration stored; flags `--credential-proxy SH_PROXY_WS_<ID>` and the mounts. Devsy writes the tokens into the sidecar itself. |
| Every minute (`tick`), 10 s after start, after wake-up                     | For each running environment: `credential status`; renew its token at half-life; configuration changed or sidecar stopped → quiet `up`; a token changed (by digest) or sidecar `waiting` → `credential sync`.                       |
| Sign-in or sign-out, Artifactory set up, w3id changed, Artifactory removed | Mounts may change: a quiet `up` of every running environment that has a sidecar.                                                                                                                                                    |
| LiteLLM key saved or removed                                               | Only a value changes: the next tick, right away, runs `credential sync`.                                                                                                                                                            |
| Environment deleted                                                        | Its tokens revoked (by description), `SH_PROXY_WS_<ID>` and `SH_ARTIFACTORY_WS_<ID>` deleted.                                                                                                                                       |
| Hourly, once the environment list has loaded                               | The same for environments deleted outside Silicon Harbor.                                                                                                                                                                           |

- A quiet `up` has no IDE launch and is not shown as an operation. Environments busy with an operation are tried
  again at the next tick.
- Environments whose `credential status` is `missing` were started before the sidecars. They are left alone in the
  background (a quiet `up` would re-create their container); their next start adds the sidecar, and the log says
  so.
- `upCredentials` throws when the secret store can't be used: an `up` without `--credential-proxy` would re-create
  the container without a sidecar. An Artifactory outage doesn't fail an `up`: the sidecar keeps the stored token,
  and the error shows in the pane.
- Devsy's own forwarding is off (`SSH_INJECT_GIT_CREDENTIALS`, `SSH_INJECT_GITHUB_CREDENTIALS`,
  `SSH_INJECT_DOCKER_CREDENTIALS` set to false on the Silicon Harbor context): it would put host tokens back into
  environments. `initializeCommand` keeps this computer's Docker logins either way (see below).

## github.ibm.com

The GitHub CLI (gh) on the host is the only GitHub sign-in, on every platform.

| Where                               | How it gets the sign-in                                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Git on the host (clone during `up`) | `gh auth setup-git --hostname github.ibm.com` makes gh Git's credential helper for that host. With a volume clone the host still reads the repository (project secrets). |
| The volume clone                    | Through the environment's sidecar: Devsy gives the clone container the CA and a netrc with the placeholders.                                                             |
| Git, gh and other tools inside      | The sidecar: `SH_GITHUB_AUTH` is `Basic` with the login from gh's `hosts.yml` and `gh auth token`. Basic, because git takes only Basic; the REST API takes it too.       |

GitHub can't issue short-lived tokens for an OAuth app, so every sidecar gets gh's token itself. It follows a new
sign-in within a minute.

### Sign-in

`gh auth login --hostname github.ibm.com --git-protocol https --web` runs without a terminal. gh then prints
`First copy your one-time code: XXXX-XXXX` and `Open this URL to continue in your web browser: <url>` and waits
(cli/cli `internal/authflow/flow.go`). Silicon Harbor reads both lines, opens the page, copies the code to the
clipboard and shows it in the pane. When gh exits successfully, it runs `gh auth setup-git`. The "Sign in" fix on
"This computer" uses the same sign-in (`GitHubSignIn`, one at a time).

### Status check

`gh api --hostname github.ibm.com --include user` returns the account (login, name, email) and the token's scopes
(`X-OAuth-Scopes`). It runs quiet: the setup log records the command, not the account details. A 401 is
"rejected, sign in again"; exit 4 or a missing `hosts.yml` entry is "not signed in"; anything else is "not checked"
with gh's message.

## Artifactory

Artifactory has no sign-in flow Silicon Harbor can drive. The pane shows how to create an identity token on
<https://eu-blue.artifactory.swg-devops.com/>, which is reachable in every VPN configuration. eu-blue is only
for that page: every API call goes to eu (`ARTIFACTORY_API_URL`); eu, eu-blue and na share their sign-ins, and
environments use eu and na. Silicon Harbor uses the identity token **once**, to create tokens of its own; the user
can revoke it afterwards. Code: `artifactory.ts`, `artifactory-tokens.ts`.

### Tokens

All are access tokens created through the Access API on `eu.artifactory.swg-devops.com`
(`POST /access/api/v1/tokens` with `{description, expires_in}`, the current token as bearer). eu and na accept the
same token. Artifactory has no refresh tokens: a token is renewed by creating a new one with it.

| Token       | Created from                     | Lifetime   | Re-created                  | Description                           | Kept                                           |
| ----------- | -------------------------------- | ---------- | --------------------------- | ------------------------------------- | ---------------------------------------------- |
| Parent      | the identity token, later itself | 90 days    | when under 30 days are left | `silicon-harbor:<computerId>:parent`  | `SH_ARTIFACTORY_PARENT`; never leaves the host |
| Environment | the parent                       | 30 minutes | when under half is left     | `silicon-harbor:<computerId>:ws:<id>` | `SH_ARTIFACTORY_WS_<ID>`; only its sidecar     |

- `<computerId>` is 12 random hex digits in `<userData>/computer-id`, so two computers of one user never touch each
  other's tokens.
- After a new parent, the old one is revoked. An old environment token is **not** revoked: requests in flight
  finish with it, and it expires on its own. No coordination with the sidecar is needed.
- Environment tokens are made only for running environments (and at each `up`): one every 15 minutes per running
  environment with the default lifetime.
- Expiry and id come from the token (a JWT: `exp`, `jti`).
- **Remove** revokes every token of this computer (environments', the old shared one, then the parent) and deletes
  the secrets.

### Status check

`GET` on a file in the electric-vapor RPM repository with the parent token as bearer; 200 is valid, 401/403
rejected. The pane shows only that, and a renewal error. Per environment, `Environment.sidecar` carries the sidecar's
state; the environment's page shows a notice when it needs attention (an error, or started before the sidecars).

### Log

Every failed request (status check and Access API) goes to the setup log (`<userData>/logs/setup.log`, also in
**Copy diagnostics**): method, URL, what kind of token was sent (an access token with issuer and expiry, or a
reference token by its length; never the token), then the whole response: status line, all headers (cookie values
left out) and the body, up to 64 KB. A request without a response logs the error and its causes (DNS, TLS, reset).
A failed setup and every check that ends in "invalid" or "unknown" add a `credentials: Artifactory …` line.

## IBM Cloud (icr.io)

docker-credential-icr holds the IBM Cloud login Docker uses for icr.io container images (environment images, the
volume-clone helper). It stores the token in the OS password store and refreshes it. Its `get` (what Docker calls)
opens the IBM Cloud login in the browser when it has no valid token.

- **Check:** `docker-credential-icr check` (0.2.0 and later; `icr.io` on stdin). It answers from the stored or
  refreshed token and never opens the browser: exit 0 with `{"ServerURL", "Email", "Name"}` (from the token; the
  token itself is never printed), exit 3 when a sign-in is needed, exit 1 for anything else (for example offline).
  A login is only removed when IAM rejects its refresh token, so a check while offline keeps it.
- **Sign in:** only when the user clicks "Sign in" in the pane: `docker-credential-icr get --show`, which opens the
  IBM Cloud login. The pane shows "Sign in to IBM Cloud in the browser window that opened" with Cancel; after 10
  minutes it stops waiting. Its answer holds the token and is not read; a `check` afterwards gets the account.
- **A login started by a pull:** parallel `get`s share one login (a lock file of the helper); while one waits in the
  browser, `check` exits 4 and the pane shows "A sign-in to IBM Cloud is waiting in your browser." with "Show
  sign-in page". That runs `get --show`, which opens the waiting login's page again right away instead of a second
  login. A closed tab comes back the same way, also when the user just runs the pull again.
- **Too old:** a helper without `check` (before 0.2.0) shows "needs an update" in the pane and an "Update" fix
  under This computer, which installs the pinned release.
- **When:** checks run with the other credentials (at app start, on window focus or when the pane opens, and the
  last check is over 10 minutes old) or on "Check again". The login in the browser only ever starts from the user's click.

## Claude Code (LiteLLM)

Claude Code in environments goes through IBM's LiteLLM gateway, `ete-litellm.ai-models.vpc-int.res.ibm.com`, which
is reachable only in the IBM network. The user creates a key on its page
(<https://ete-litellm.ai-models.vpc-int.res.ibm.com/ui/api-keys/?create=true>; `ete-litellm.bx.cloud9.ibm.com`
redirects there) and pastes it into the pane once. Code: `litellm.ts`.

- **Every `up`** passes `--workspace-env ANTHROPIC_BASE_URL=https://ete-litellm.ai-models.vpc-int.res.ibm.com` and
  `--workspace-env ANTHROPIC_AUTH_TOKEN=sh_placeholder_ete_litellm`. Devsy writes them into the environment's env
  file, which its agent applies to every SSH session, so IDE terminals and the IDE's Claude Code extension see them.
  Devsy merges the file and never removes a variable, so both are set whether or not a key is: without one, the
  sidecar sends the placeholder, LiteLLM answers 401 and Claude Code shows it. `ANTHROPIC_AUTH_TOKEN` (not
  `ANTHROPIC_API_KEY`) because Claude Code sends it as `Authorization: Bearer` and takes it without asking.
- **The sidecar** swaps the placeholder for `SH_LITELLM_AUTH`, the user's key itself: Silicon Harbor creates no keys
  of its own. Its Envoy route has no timeout (`timeout: 0s`), so long streamed answers aren't cut off.
- **TLS:** Claude Code trusts the operating system's store as well as its own (`CLAUDE_CODE_CERT_STORE`, default
  `bundled,system`), so the CA added by the repository's `secrets-changed.sh` is enough; otherwise
  `NODE_EXTRA_CA_CERTS`.
- **Check:** `GET /v1/models` with the key: 200 works, 401/403 rejected (also an expired key), anything else or no
  answer "not checked". Then `GET /key/info` (the calling key's row) for `info.expires`; a key limited to model calls
  may not get it, and nothing is shown then. A key is checked before it is stored; one LiteLLM rejects is not kept,
  one that can't be checked (outside the IBM network) is.

## How current the states are

| Page          | Checked                                                                                                                                                                                                                                 |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This computer | At app start, after each fix, on "Check again", when the page opens and the last check is over 10 minutes old, and every hour in the background (keeps the header's Ready / issue status current).                                      |
| Credentials   | At app start and when the window gets the focus, when the pane opens — each time only when the last check is over 10 minutes old; on "Check again", after a sign-in or a saved token. The sidecars' states every minute (see Delivery). |

Each entry shows "Checked … ago".

The header shows "Ready" only when both pages are: no issue under This computer and every sign-in OK
(`src/renderer/src/lib/readiness.ts`). A sign-in that This computer already reports (gh not signed in, the IBM Cloud
helper missing) counts once. Claude Code is optional: no LiteLLM key is no issue, a key that fails is. A click leads to This computer when it has an issue, else to Credentials. While a
sign-in is still checked (the IBM Cloud check answers later) the header shows "Checking…", never "Ready". The
warning bar on the environments page follows the same rules.

## Lifecycle hooks: what they can use

Silicon Harbor runs every `up` with `--wait-for postStartCommand` (Devsy fork, v1.27.1-phw.7): `onCreateCommand`,
`updateContentCommand`, `postCreateCommand` and `postStartCommand` run before `up` returns and the IDE opens. With
the sidecars, credentials no longer depend on a connection to this computer: Git, gh and other tools reach
github.ibm.com and Artifactory in every hook, `postAttachCommand` included, and in background jobs. The files in
`/run/secrets` are written before the hooks run.

`initializeCommand` runs on this computer, as the spec says: on Linux directly, on Windows and macOS in the
volume-clone helper container, which stands in for the host. There it uses this computer's Docker logins (fork,
phw.14), so a `docker pull` from icr.io works as it does in a terminal; the dev container gets none of them.
Before phw.14, `SSH_INJECT_DOCKER_CREDENTIALS=false` also took them from the helper: "no basic auth credentials".

### What the environment sees of /run/secrets (verified 2026-11-20, Linux, `--clone-into-volume`, Devsy phw.6)

- `/run/secrets` is a tmpfs (`mode=755`, `noexec`) owned by root; each file is `0600`, owned by the container user.
- If `devcontainer.json` mounts its own volume at `/run/secrets` (electric-vapor's `electric-vapor-secrets`, shared
  by its containers), Devsy writes the files into that volume instead (fork, phw.8 or later). All values are the
  same for every environment of a computer, so sharing it keeps working.
- Every `up` rewrites the files, each in one step (fork, phw.9); `onSecretsChangedCommand` (phw.10) runs when a value
  changed.
- Devsy masks the values in hook output and setup history (`***`), including the w3id.
