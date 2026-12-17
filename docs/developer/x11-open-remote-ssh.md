# GUI tools in IBM Bob (open problem)

Status, December 2026: no solution chosen. GUI tools started in an environment from IBM Bob find no
`DISPLAY`. VS Code and Silicon Harbor's own terminal work. This page collects what we know and the
options, to decide later.

## How X11 reaches an environment today

Our Devsy fork implements X11 forwarding itself (`pkg/x11`, `pkg/ssh/server/x11.go`) and writes
`ForwardX11 yes` and `ForwardX11Trusted yes` into the SSH configuration of every environment. A
client that requests X11 for a session gets a display (`:10`, `:11`, …) in the container. Its
connections travel back over the SSH connection to the client, which connects them to the local
display. The real X cookie never leaves the user's computer: the container gets a stand-in that the
client swaps.

```
YOUR COMPUTER                                     CONTAINER (the environment)
─────────────                                     ───────────────────────────
IDE
└─ SSH extension (connects to Host <id>.devsy)
      │ ProxyCommand: SSH bytes over stdin/stdout
      ▼
devsy workspace ssh --stdio      (one process per IDE connection)
      │
      │ ① Devsy's own SSH connection (Devsy's agent, docker exec)
      ├══════════════════════════════════════▶ devsy ssh-server   (Devsy's)
      │
      │ ② on ①: starts a second server, pipes the IDE's bytes through unchanged
      └──────────────────────────────────────▶ devsy ssh-server --stdio   (the IDE's)
                                                 └─ sessions: IDE server → terminals, GUI tools
```

The IDE's SSH conversation is end to end with ②. The proxy in between cannot add an X11 request:
only the client can.

Measured on Linux with real Devsy (December 2026):

| Client                                                   | `DISPLAY` in the session                  |
| -------------------------------------------------------- | ----------------------------------------- |
| `devsy workspace ssh` (Silicon Harbor's "Open terminal") | `:10.0`, X clients reach the local screen |
| OpenSSH with Devsy's config (how VS Code connects)       | `:10.0`, X clients reach the local screen |
| OpenSSH without X11 (how Bob connects)                   | unset                                     |

## Why Bob has no display

Two problems, one behind the other.

1. **The SSH extension never requests X11.** Bob, and VSCodium, connect through Open Remote - SSH
   (`jeanp413.open-remote-ssh`). Its default client is the ssh2 JavaScript library, which the
   extension never asks for X11 and which ignores `ForwardX11` in the SSH config.
   [Issue #49](https://github.com/jeanp413/open-remote-ssh/issues/49) has been open since
   January 2023.
2. **Even with X11, the IDE server would lose its display.** The extension starts its server in the
   background from a short-lived session, then the session exits. The server inherits the session's
   `DISPLAY`, but in Devsy, as in OpenSSH, a display lives only as long as the session that
   requested it. Replayed with OpenSSH through a ControlMaster, as Bob 2.3.0's local client does it:
   the server sees `DISPLAY=:10.0`, and once the session has ended, `xdpyinfo` reports "unable to
   open display". Any fix for problem 1 alone, upstream included, runs into this.

Why VS Code's Remote - SSH works despite problem 2 is not verified: probably it keeps the session
that starts its server open.

## Versions

| What                                   | Open Remote - SSH                      | X11-relevant                                                                                                                       |
| -------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Bob 2.2.1                              | 0.1.2                                  | ssh2 only                                                                                                                          |
| Bob 2.3.0                              | 0.4.0, adapted by the Bob team         | new `remote.SSH.useLocalSSHClient` (off by default): local OpenSSH with a ControlMaster for **every** SSH host, no prompts allowed |
| Upstream 0.6.0 (10 Nov 2026) and later | `remote.SSH.connectionBackend: native` | opt-in; [#401](https://github.com/jeanp413/open-remote-ssh/issues/401) proposes making it the default                              |
| VSCodium                               | upstream, installed by Devsy           | as upstream                                                                                                                        |

## Security

`ForwardX11Trusted yes` lets any process in the environment read the other X11 windows on the
user's screen, log keystrokes typed into them and send keystrokes to them. On Fedora with Wayland
that covers only X11 (Xwayland) windows. On an Xorg desktop it covers the whole screen, and on
macOS only XQuartz windows. A local shell in such a window would let a process escape the
container. This applies to VS Code today and to every option below; untrusted X11 (the X SECURITY
extension) would close it but breaks some applications. Decided for now: keep trusted X11.

## Options

### A. The proxy requests the display (code on the fork's branch `x11-proxy-display`)

`devsy workspace ssh --stdio` reads the client's SSH identification line (`SSH-2.0-ssh2js…` for
the ssh2 library) before passing everything on. For such a client, it starts a second internal
server over ①, requests X11 there itself and starts the IDE's server ② with `DISPLAY` and
`XAUTHORITY`.

- Works with every Bob version and with VSCodium, without IDE settings.
- Solves problem 2 too: the display lives as long as the IDE's connection.
- Harmless once the extension can do X11: a session that requests its own display replaces ours.
- Against it: a workaround that guesses the client from its identification line, in a code path
  every IDE uses. Two Bob windows on one environment: closing the first window breaks the display
  of the second until it reconnects.

### B. Display per connection, IDE switched to OpenSSH

1. Devsy's server keeps a display until the SSH connection closes, not just its session (solves
   problem 2 for every OpenSSH-based client).
2. Devsy writes `remote.SSH.useLocalSSHClient: true` into Bob's settings, and
   `remote.SSH.connectionBackend: native` into VSCodium's, as it writes `remote.SSH.useExecServer`
   today.

- No guessing in the proxy; uses the extension's own OpenSSH path.
- Against it: only Bob 2.3.0 and later. The setting applies to every SSH host in Bob, and the local
  client runs without prompts, so Bob's connections to other hosts that ask for a password or
  passphrase would stop working. New and little-tested code path in Bob. Needs OpenSSH on the
  computer (standard on Linux and macOS, built into Windows 10/11).

### C. Fix it upstream

X11 in Open Remote - SSH's ssh2 client: request X11 on a session that lives as long as the
connection, and serve the X11 channels. Then Bob and VSCodium bundle that version.

- The right place for problem 1, and it helps every user of the extension, not only Devsy's.
- Against it: problem 2 still needs the long-lived session (or Devsy change B1). Out of our hands
  and slow: Bob is at 0.4.0 while upstream is at 0.6.2.

### D. One display per environment, independent of the IDE

Whoever runs on the user's computer while an environment runs (Silicon Harbor's main process, or a
Devsy daemon) holds one X11-forwarding session to the environment while the computer has a display.
The display gets a fixed number (`:10`), and `DISPLAY` is set for every process in the container.

- Works for every IDE and client, also for lifecycle commands and background jobs; `DISPLAY` stays
  valid across IDE reconnects and with several windows.
- Against it: the display exists whenever the environment runs, not only while an IDE is
  connected, a larger exposure given trusted X11. Silicon Harbor (or a daemon) has to run. The
  container's environment has to carry `DISPLAY` before any IDE connects. Most new code of all
  options.

### E. Share the display socket directly (rejected)

Mount `/tmp/.X11-unix` and a cookie into the container (Linux only).

- Against it: `DISPLAY` and the Xwayland cookie file change on every login, so containers keep
  stale values. On Fedora, SELinux blocks containers from the display socket. Does not work for
  macOS or Windows.

## Open questions

- How does VS Code's Remote - SSH keep its server's display alive?
- Do two Bob windows on one environment matter (options A and B1)?
- Which GUI tools do the teams use, and do they work with untrusted X11?
- Is the Bob team open to X11 in their adapted extension, or to `useLocalSSHClient` per host?
