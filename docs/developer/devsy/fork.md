# The Devsy fork

Silicon Harbor bundles the CLI of [imphil/devsy](https://github.com/imphil/devsy), a fork of
[Devsy](https://github.com/devsy-org/devsy) on branch `main-fork`. Releases are tagged
`v<upstream version>-phw.<n>`; the agent inside containers is downloaded from the same release.

## What the fork adds

| In     | Change                                                                                                                                                                                   |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| phw.6  | Releases from a fork (the release repository is a build-time setting; unsigned macOS builds without Apple secrets; CLI binaries and the volume bootstrap image published by the release) |
| phw.6  | Workspace source cloned into a Docker volume (`--clone-into-volume`), X11 forwarding, a separate local daemon socket per Devsy home, Windows fixes for SSH and IDE launch                |
| phw.7  | `--wait-for <phase>`: lifecycle hooks up to that phase run before `up` returns; Git and GitHub CLI credentials in lifecycle hooks; complete setup history for volume clones              |
| phw.8  | File secrets written into a `/run/secrets` mount from `devcontainer.json`                                                                                                                |
| phw.9  | Secret files replaced in one step (temporary file, then rename)                                                                                                                          |
| phw.10 | `customizations.devsy.onSecretsChangedCommand`                                                                                                                                           |
| phw.11 | Credential proxy (`--credential-proxy`, `workspace credential sync/status`): a per-workspace Envoy sidecar swaps placeholders for real credentials                                       |
| phw.12 | Long secrets in the OS keyring stored in chunks (Windows Credential Manager and macOS Keychain take about 2 KB per entry)                                                                |
| phw.13 | Windows: the credential proxy image recipe is embedded with LF (it was CRLF, so the holder could not start); a holder that stops right after starting is replaced or reported            |
| phw.14 | Volume clone: the helper container (initializeCommand, image pulls) has the host's Docker logins even with `SSH_INJECT_DOCKER_CREDENTIALS=false`; the dev container still has none       |
| phw.15 | Podman: credential proxy with the podman provider and rootless Podman, engine queries both engines accept, the machine of the active connection, Podman's unreachable errors             |

## Making a release

1. Commit to `main-fork` and push it to `imphil`.
2. Tag `v1.27.1-phw.<n>` and push the tag.
3. Publish a GitHub release for the tag (`gh release create … --verify-tag --generate-notes`); this
   starts the build. All CLI binaries are cross-compiled on Linux runners (about 10–15 minutes). The
   desktop app and its Homebrew, Flatpak and update jobs run only when the repository variable
   `DEVSY_BUILD_DESKTOP` is `true`.
4. When the CLI binaries are attached, pin them in Silicon Harbor ([](../packaging.md)).

To try a change first, release it as a prerelease, `v1.27.1-phw.<n>-rc<m>`
(`gh release create … --prerelease`), and package a test build of Silicon Harbor with it (see
[](../packaging.md)). Pin only a final `phw.<n>`.
