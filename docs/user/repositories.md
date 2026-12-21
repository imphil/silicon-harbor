# Prepare a repository

For maintainers of a repository's `.devcontainer/devcontainer.json`. Silicon Harbor runs it with
the Devsy engine like any dev container configuration, and adds credentials that your setup
scripts and tools can use.

## What a repository needs

- The repository is reachable over HTTPS on github.ibm.com.
- `devcontainer.json` names an image users can pull, for example from `icr.io` (Docker uses the
  user's IBM Cloud login) or builds one from a `Dockerfile`.
- The image trusts Silicon Harbor's certificate authority, ideally through the
  [reference script](#trust-the-certificate-authority).

## How credentials reach an environment

Environments never hold the user's tokens. They hold **placeholders**: fixed strings, the same for
every user, which tools send where they would send a token. Next to each environment runs a
**credential sidecar**. When a request to github.ibm.com, Artifactory or IBM's LiteLLM gateway
carries the placeholder in its `Authorization` header (as a `Bearer` or `token` value, or as the
password of `Basic`), the sidecar replaces it with that environment's real token. Requests without
the placeholder are passed on unchanged, and so is every other server, with its own certificate.

To read those requests, the sidecar presents certificates from a certificate authority (CA) that
Silicon Harbor creates on each computer. The CA can only vouch for github.ibm.com,
eu.artifactory.swg-devops.com, na.artifactory.swg-devops.com and
ete-litellm.ai-models.vpc-int.res.ibm.com; tools reject anything else it signs. The environment has
to trust it, see below.

Each environment gets its own Artifactory token, valid for 30 minutes and renewed while
it runs. A placeholder copied out of an environment is worthless, and so is a token after it
expires.

### Placeholders

Never changing; bake them into container images or configuration files as you like. github.ibm.com:

```text
sh_placeholder_github_ibm_com
```

Artifactory (eu. and na.artifactory.swg-devops.com), one line:

```text
eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiIsImtpZCI6InNpbGljb24taGFyYm9yLXBsYWNlaG9sZGVyIn0.eyJpc3MiOiJzaWxpY29uLWhhcmJvciIsInN1YiI6ImpmcnRAc2lsaWNvbi1oYXJib3IvdXNlcnMvcGxhY2Vob2xkZXIiLCJzY3AiOiJhcHBsaWVkLXBlcm1pc3Npb25zL3VzZXIiLCJhdWQiOiIqQCoiLCJqdGkiOiJzaWxpY29uLWhhcmJvci1wbGFjZWhvbGRlciJ9.sh_placeholder_artifactory_swg_devops_com
```

The Artifactory placeholder looks like an access token (a JWT) so that the JFrog CLI accepts it.

IBM's LiteLLM gateway (ete-litellm.ai-models.vpc-int.res.ibm.com), as a `Bearer` value:

```text
sh_placeholder_ete_litellm
```

### Claude Code

Every environment has these variables in its shells, so Claude Code works through the gateway with
the user's key without any setup in the repository:

| Variable               | Value                                               |
| ---------------------- | --------------------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://ete-litellm.ai-models.vpc-int.res.ibm.com` |
| `ANTHROPIC_AUTH_TOKEN` | `sh_placeholder_ete_litellm`                        |

Claude Code must trust the CA: the [reference script](#trust-the-certificate-authority) adds it to
the system store, which Claude Code reads. Don't set `ANTHROPIC_API_KEY` in the image or in
`devcontainer.json`.

## Files in /run/secrets

Before any lifecycle command runs, Devsy writes these files, owned by the container user with mode
`0600`:

| File                                | Contents                                                           |
| ----------------------------------- | ------------------------------------------------------------------ |
| `/run/secrets/EXTRA_CA_CERTS`       | Certificate authorities to trust, PEM (today Silicon Harbor's CA)  |
| `/run/secrets/GITHUB_IBM_COM_TOKEN` | The github.ibm.com placeholder, while the user is signed in        |
| `/run/secrets/ARTIFACTORY_TOKEN`    | The Artifactory placeholder, while the user has set Artifactory up |
| `/run/secrets/IBM_USER`             | The user's w3id                                                    |
| `/run/secrets/CREDENTIALS_MANAGED`  | `yes`: credentials are provided and renewed from outside           |

The token files hold placeholders, so scripts that build `~/.netrc` or the JFrog CLI configuration
from them keep working unchanged and now write placeholders. Once your image bakes the placeholders
in, you don't need these two files any more.

`/run/secrets` is an in-memory file system, unless `devcontainer.json` mounts a volume there itself
(for example one shared by all your containers): then Devsy writes into that volume. Every
environment of a computer gets the same values, so a shared volume keeps working. Values are masked
as `***` in hook output and setup history.

## Trust the certificate authority

This is the one step left at runtime: the CA differs from computer to computer. Copy
{download}`secrets-changed.sh <reference/secrets-changed.sh>` to `.devcontainer/` and run it from
`onSecretsChangedCommand` (see below), with Node's variable in `containerEnv`:

```json
{
  "containerEnv": { "NODE_EXTRA_CA_CERTS": "/run/secrets/EXTRA_CA_CERTS" },
  "customizations": {
    "devsy": {
      "onSecretsChangedCommand": "bash .devcontainer/secrets-changed.sh"
    }
  }
}
```

Containers run RHEL 8 or 9. The script adds the certificates in the file (one, or a bundle of
several) to the system trust store with `update-ca-trust`; nothing in it is specific to Silicon
Harbor. Red Hat's packages use that store: git, curl, dnf, Python and Red Hat's pip, Node and npm,
and every OpenJDK (Maven, Gradle).

It needs `sudo` without a password for the container user, or runs as root. Devsy runs every
lifecycle command as the container user through `su`, so the image needs `util-linux`, which
`ubi-minimal` lacks.

A few tools bring their own certificates instead:

| Tools                                                                                           | What to do                                                                    |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A Node that is not Red Hat's, like the one an IDE server brings along                           | `NODE_EXTRA_CA_CERTS` in `containerEnv`, as above                             |
| pip from PyPI (for example upgraded in a venv) and packages that use `certifi`, like `requests` | `REQUESTS_CA_BUNDLE=/etc/pki/tls/certs/ca-bundle.crt`, see below              |
| A JDK that is not Red Hat's (for example under `/opt`)                                          | `keytool -importcert -cacerts` in your hook, once per certificate in the file |
| conda                                                                                           | `conda config --set ssl_verify /etc/pki/tls/certs/ca-bundle.crt` in your hook |

`REQUESTS_CA_BUNDLE` points to the system bundle, which `update-ca-trust` keeps current, so it never
changes. Best set it in the container image, where it applies to every process, whichever pip or
venv:

```dockerfile
ENV REQUESTS_CA_BUNDLE=/etc/pki/tls/certs/ca-bundle.crt
```

Otherwise put it in `containerEnv`. Upgrading pip alone does not help: pip uses the system store by
itself only from version 24.2 on Python 3.10 or newer, and RHEL 9's `python3` is 3.9. `SSL_CERT_FILE`
does not help either, as `requests` ignores it.

```{literalinclude} reference/secrets-changed.sh
:language: bash
```

## Give tools the placeholders

Anything that sends the placeholder for the right server works. The usual places:

**netrc** (git, curl, pip, conda, Python `requests`):

```text
machine github.ibm.com login x password sh_placeholder_github_ibm_com
machine eu.artifactory.swg-devops.com login <w3id> password <Artifactory placeholder>
machine na.artifactory.swg-devops.com login <w3id> password <Artifactory placeholder>
```

**npm** (`~/.npmrc`):

```ini
//eu.artifactory.swg-devops.com/artifactory/api/npm/<repository>/:_authToken=<Artifactory placeholder>
```

**pip** (`pip.conf`), when not using netrc:

```ini
[global]
index-url = https://<w3id>:<Artifactory placeholder>@eu.artifactory.swg-devops.com/artifactory/api/pypi/<repository>/simple
```

**Maven** (`~/.m2/settings.xml`):

```xml
<servers>
  <server>
    <id>artifactory</id>
    <username><!-- w3id --></username>
    <password><!-- Artifactory placeholder --></password>
  </server>
</servers>
```

**gh** (`containerEnv`): `"GH_HOST": "github.ibm.com"` and
`"GH_ENTERPRISE_TOKEN": "sh_placeholder_github_ibm_com"`.

**JFrog CLI**:

```sh
jf config add na-art --url https://na.artifactory.swg-devops.com \
  --access-token "<Artifactory placeholder>" --interactive=false
```

Don't add a refresh token to the JFrog CLI configuration: the CLI would try to renew a placeholder.

**dnf/yum** (`.repo` file): `username=<w3id>` and `password=<Artifactory placeholder>`.

## Build your files when secrets change

Name a command that reacts to `/run/secrets` in `customizations.devsy.onSecretsChangedCommand`:

- It runs as the container user right after Devsy writes `/run/secrets`: on the first start,
  before `onCreateCommand`, and then whenever a value changed, also in a running environment (for
  example after the user changed the w3id, or the CA was replaced).
- It takes the same forms as the lifecycle commands (a string, an array, or an object of named
  commands).
- If it fails, the failure is logged and the remaining setup goes on. It runs again with the next
  change.
- Other dev container tools ignore it.

Make it safe to run again, and write each file in one step, so tools never read a half-written
file. The reference script above is such a command; existing scripts that build netrc and the JFrog
CLI configuration from `/run/secrets` can run next to it.

Scripts that rebuild those files in every new terminal (from `/etc/profile.d`, for example) can stop
once the command has run: let it leave a stamp, and rebuild only without one. There is no file to
check whether the command is supported; it shows that by running. Tools that ignore it never leave
the stamp, so the terminal scripts keep working there.

```sh
# in the onSecretsChangedCommand
write_netrc # your script that builds ~/.netrc from /run/secrets
mkdir -p ~/.cache && touch ~/.cache/secrets-changed-command

# in /etc/profile.d
[ -f ~/.cache/secrets-changed-command ] || write_netrc
```

## Leave logins and renewal to Silicon Harbor

Scripts that ask for a login or renew tokens themselves should step aside when the credentials are
provided from outside the environment, also when a token file is missing (the user hasn't signed in
yet, for example):

```sh
if [ -f /run/secrets/CREDENTIALS_MANAGED ]; then
  echo "Credentials are provided by the tool that runs this environment; no login needed." >&2
  exit 0
fi
# ... your existing login or renewal ...
```

Without Silicon Harbor (for example in VS Code's Dev Containers extension) the file is missing, and
your scripts work as before. The file only says who looks after credentials; whether the scripts
hear about changes is the stamp's job, see above.

## Lifecycle commands and credentials

The sidecar works whenever the environment runs, independent of the IDE or of a connection to the
user's computer. Git, gh, pip, npm and the other tools can use github.ibm.com and Artifactory in
every lifecycle command, `postAttachCommand` included, in the IDE, in terminals and in background
jobs.

## Network, host name and ports

The environment shares its network with the sidecar, which Silicon Harbor sets up:

- It is on the `devsy-credential-proxy` Docker network (created when needed), like every other
  environment, so it uses Docker's DNS and reaches other containers on that network by name.
- Its host name is `<environment id>.silicon-harbor.ibm.com`.
- Devsy ignores the options of `devcontainer.json` that would set these, with a warning in the log:
  `appPort`, and in `runArgs` `--network`, `--network-alias`, `--hostname`, `-p`, `-P`, `--expose`,
  `--dns*`, `--add-host`, `--mac-address`, `--ip*` and `--link*`. Other `runArgs` apply. Use
  `forwardPorts` to reach a port from the user's computer.
- Docker Compose configurations aren't supported.
- Only HTTPS (port 443) to github.ibm.com and Artifactory is handled. Plain HTTP to them goes out
  without credentials.
