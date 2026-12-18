# The computer check: check · fix · install

What "This computer" (Settings) and first-run setup check, and what the fix
buttons do. Code: `src/main/requirements/`, `src/main/installers/`,
manifest: `resources/installers/manifest.json`.

## Principles

- **Checks only read.** They run at app start and on "Check again".
- **Fixes run only on a click**, except starting Silicon Harbor's Podman machine (Windows, macOS) (no admin rights, no download), which runs by itself once per app session. Privileged steps use the normal OS prompt:
  macOS password dialog (`osascript … with administrator privileges`), Windows
  UAC (`Start-Process -Verb RunAs`), Linux polkit (`pkexec`). No own helper or
  service.
- **Installers are pinned and verified.** Every download is HTTPS, hashed while
  writing, and only run when its sha256 matches the manifest. An entry without a
  checksum is never run.
- **The Docker config is merged, never replaced.** Only
  `credHelpers["icr.io"] = "icr"` is added; a backup is written next to it
  (`config.json.silicon-harbor-backup`); writes are atomic. An unreadable config
  is left alone.
- **Re-login / reboot.** Fixes that need one are remembered in
  `<userData>/requirements-pending.json`. A check clears its entry once it sees
  the change took effect; a reboot clears all entries.
- All external commands go through `Host` (`src/main/requirements/host.ts`), so
  every check and fix is unit-tested with a fake per platform
  (`src/main/__tests__/requirements.test.ts`).

## Per requirement

| Requirement                          | Platforms      | Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Container engine: Podman**         | Linux          | `podman`, `crun` and `/usr/bin/fuse-overlayfs` present; `podman --version` ≥ 5.0; `podman info --format {{json .}}` with Silicon Harbor's settings (below) answers, reports `crun` as its runtime and more than one UID mapping (subordinate IDs); `loginctl show-user <user> --property=Linger` is `yes`.                                                                                                                                                                                                                                                                                                                                                                                                              | Missing packages → `pkexec dnf install -y podman crun fuse-overlayfs` (Fedora only; elsewhere the check names the packages). Too old → `dnf upgrade`. No subordinate IDs → append the next free 65536 IDs after every range in `/etc/subuid` and `/etc/subgid` to both (elevated; works for directory users too, unlike `usermod`), then `podman system migrate`. No linger → `loginctl enable-linger`, elevated only if that is refused. The `.rpm` depends on the three packages, so a fresh install usually has them.                                                                                                                                                                                                                                                                                                         |
| **Container engine: Podman machine** | Windows, macOS | `podman.exe` in `%ProgramFiles%\Podman` (also the legacy `RedHat\Podman` and the per-user folder, or on PATH); on macOS `/opt/podman/bin/podman`. `--version` ≥ 6.0, on Intel Macs ≥ 5.8 (Podman 6 dropped them). Windows only: Hyper-V's optional feature on (`Win32_OptionalFeature` `Microsoft-Hyper-V-All`, InstallState 1; none at all on Windows Home), and the user in Hyper-V Administrators (`whoami /groups` has S-1-5-32-578). Apple Silicon only: Rosetta installed (`/usr/bin/arch -x86_64 /usr/bin/true`). Then the machine `silicon-harbor` in `podman machine list --format json` (with the provider from our settings: Hyper-V, or applehv on macOS), running, and `podman info` answering through it. | Missing or old → the pinned MSI per machine (`ALLUSERS=1`, `SKIP_CONFIG_FILE_CREATION=1`, UAC), or on macOS the pinned pkg (password prompt). Hyper-V off → one UAC prompt: `Enable-WindowsOptionalFeature … Microsoft-Hyper-V-All` and `podman system hyperv-prep` (VSock registry entries, the group) → needs reboot. Not in the group → `podman system hyperv-prep` (UAC) → needs re-login. No Rosetta → `softwareupdate --install-rosetta --agree-to-license` (password prompt). No machine → `podman machine init silicon-harbor --cpus <half> --memory <half, 4–16 GiB> --disk-size 200 --now` (downloads about 1 GB). No host CA import: every registry is publicly signed and the network doesn't inspect TLS. Stopped → `podman machine start`, **automatically** once per app session. Not answering → stop and start. |
| **XQuartz**                          | macOS          | `/Applications/Utilities/XQuartz.app` (or `/Applications/XQuartz.app`); version from `Info.plist`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Download + `installer -pkg … -target /` (password prompt) → needs re-login. Until `DISPLAY` is set it shows ok with "Log out and back in once to finish." (does not block first run).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **docker-credential-icr**            | all            | Binary on PATH or in the user bin dir (version from `--version`) (macOS `/usr/local/bin`, Fedora `~/.local/bin`, Windows `%LOCALAPPDATA%\Programs\docker-credential-icr`; also prepended to the Devsy CLI's PATH); `credHelpers["icr.io"] == "icr"` in `$DOCKER_CONFIG/config.json` or `~/.docker/config.json`. Version 0.2.0 or later (`check`, see credentials.md); older → "Update".                                                                                                                                                                                                                                                                                                                                 | Missing binary → download, then install into the user bin dir: macOS via the admin prompt (staged in a temp dir), Windows plus adding the folder to the user's PATH. Releases are archives: the binary is unpacked with the system `tar` (Windows' built-in `tar.exe` also reads zip). It must be on the user's own PATH because the `credHelpers` entry is shared with their own `docker`. Then merge the config (backup + atomic write).                                                                                                                                                                                                                                                                                                                                                                                       |
| **Git sign-in: GitHub CLI**          | all            | Git present (macOS: command line tools via `xcode-select -p` or Homebrew git; Windows: `git --version`; Linux: on PATH). `gh` on PATH or where its installer puts it (`%ProgramFiles%\GitHub CLI`, `/usr/local/bin`). `github.ibm.com` listed in gh's `hosts.yml` (`$GH_CONFIG_DIR`, else `%AppData%\GitHub CLI` or `~/.config/gh`; read as a file, so no token reaches the setup log); `gh auth git-credential` as Git's credential helper for `https://github.ibm.com` (or globally); warns about a `url.*.insteadOf` rule that rewrites `https://github.ibm.com` (e.g. to SSH), without a fix.                                                                                                                       | No Git → macOS: `xcode-select --install` (Apple's dialog); Windows: Git for Windows (Inno Setup, silent, UAC). No gh → macOS: pinned pkg (password prompt); Windows: pinned MSI (UAC); Fedora: `pkexec dnf install -y gh git`. Not signed in → the browser sign-in of Settings › Credentials (`gh auth login --web` without a terminal; the one-time code is shown and copied, the page opens), then `gh auth setup-git --hostname github.ibm.com`. Signed in but not used by Git → `gh auth setup-git --hostname github.ibm.com`.                                                                                                                                                                                                                                                                                               |
| **IDE**                              | all            | Like Devsy (`pkg/ide/vscode/open.go`): `code` / `bobide` / `codium` on PATH, then the macOS app paths; `--version`. Ok when the default IDE (Settings › IDE, IBM Bob unless changed) is found. A single installed IDE is always ok and becomes the default. Warn only when several are found and the default is not among them.                                                                                                                                                                                                                                                                                                                                                                                         | None found → opens the IBM Bob download page (`https://bob.ibm.com/download?bob=ide`). No automatic install. Settings › IDE lists each IDE (installed, version, "Use by default", or a Download button to the vendor's page).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

The GitHub CLI is the sign-in to github.ibm.com on every platform: it is Git's credential helper for github.ibm.com, and Devsy forwards its token into environments (see [credentials.md](credentials.md)).

### Podman machine settings (Windows, macOS)

`src/main/engine/machine.ts` writes `~/.silicon-harbor/podman/containers.conf`
(`[machine] provider = "hyperv"`; on macOS `"applehv"`, with `rosetta = true` on Apple
Silicon) on every start. Devsy and the checks get it as
`CONTAINERS_CONF_OVERRIDE`, and `CONTAINER_CONNECTION=silicon-harbor`, so every
podman call reaches our machine whatever the user's default connection is, and
Podman lists our provider's machines (its default on Windows is WSL, on macOS
libkrun, which can't use Rosetta). Podman's install folders go in front of
Devsy's PATH. The user's own machines are left alone.

### Podman settings (Linux)

Silicon Harbor uses Devsy's `podman` provider with settings of its own
(`src/main/engine/podman.ts`), written to `~/.silicon-harbor/podman/` on every
start and passed to Devsy and to the checks:

- `CONTAINERS_STORAGE_CONF` → `storage.conf`: a separate container store under
  `~/.local/share/silicon-harbor/containers/storage` with fuse-overlayfs
  (runroot in `$XDG_RUNTIME_DIR/silicon-harbor/containers`). The user's own
  store is left alone: switching it to fuse-overlayfs would need
  `podman system reset`, which deletes their containers (Toolbx among them).
  The user's plain `podman ps` therefore does not list Silicon Harbor's
  containers; with both variables set, it does.
- `CONTAINERS_CONF_OVERRIDE` → `containers.conf`: `runtime = "crun"`, whatever
  the distribution's default is. Applied on top of the user's own
  `containers.conf`.

## Installer manifest

`resources/installers/manifest.json`, validated with zod at load
(`src/main/installers/manifest.ts`), bundled into the main process at build
time.

| Item                  | Version | Targets                                                                                                                                                                                                                               | Checksum source                                                                            |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Podman                | 6.2.1   | win32-x64 (msi, `msiProperties: ["ALLUSERS=1", "SKIP_CONFIG_FILE_CREATION=1"]`: no machine-wide provider file, ours comes from `CONTAINERS_CONF_OVERRIDE`), darwin-arm64 (pkg), darwin-x64 (pkg, 5.8.11: Podman 6 dropped Intel Macs) | GitHub release asset `digest` (podman-container-tools/podman)                              |
| XQuartz               | 2.8.6   | darwin-arm64/x64 (pkg, universal)                                                                                                                                                                                                     | GitHub release asset `digest`                                                              |
| GitHub CLI            | 2.105.0 | darwin-arm64/x64 (pkg, universal), win32-x64 (msi)                                                                                                                                                                                    | GitHub release asset `digest`                                                              |
| Git for Windows       | 2.56.1  | win32-x64 (Inno Setup exe)                                                                                                                                                                                                            | GitHub release asset `digest`                                                              |
| docker-credential-icr | 0.1.0   | tar.gz (macOS arm64/x64, Linux x64), zip (Windows x64)                                                                                                                                                                                | sha256 from the GitHub release asset digests; `archive` + `member` name the binary inside. |

### Updating an entry

1. Read the release's asset metadata, e.g.
   `curl -s https://api.github.com/repos/<owner>/<repo>/releases/latest`.
   github.com returns a `digest: "sha256:…"` per asset; vendors' own checksum files
   (`*.sha256`, `SHA256SUMS`) are equally fine. Don't hash a download you made
   yourself — that only proves what you received.
2. Update `version`, `url` and `sha256` per target, and `updated`.
3. `npm test` (validates the manifest), then try the fix on a test machine.

docker-credential-icr assets are `"kind": "binary"` with `"archive": "tar.gz" | "zip"`
and `"member"` (the binary's file name inside the archive, no paths). Its
release publishes no checksum files; take the sha256 from each asset's
`digest` in the GitHub release API.

## Trying it

- Unit tests: `npm test` (fakes for macOS, Windows, Linux).
- Read-only checks on this machine:
  `SH_REAL_CHECK=1 SH_REAL_CHECK_OUT=/tmp/checks.json npx vitest run src/main/__tests__/real-check.test.ts`
- Fixes and installers can only be verified on the macOS/Windows/Fedora test
  machines (manual release checklist).
