# Container engine: Podman instead of Rancher Desktop (open decision)

Status, December 2026: options collected, not decided. The recommended option needs a spike first
(see the end of this page).

Today Silicon Harbor runs dev containers on Docker CE (Linux) and on Rancher Desktop with dockerd
(Windows: WSL2; macOS: Lima with VZ and Rosetta). We want to move to Podman. This page collects the
constraints, what we found out, and the options.

## Why change

- **Checkpointing.** Podman checkpoints and restores containers with CRIU. That needs rootful
  Podman and a kernel with checkpoint/restore support.
- **One setup on every platform.** Corner cases such as UID/GID mapping, rootless versus rootful,
  and file ownership are hard enough once. Different engines per platform multiply them.
- **A kernel we choose.** Sandboxing tools inside containers (for example nono with recent Landlock
  versions) needs new kernels. On Windows, WSL2 runs Microsoft's kernel, on Microsoft's schedule:
  WSL stayed on 6.6 until 2.7.5 moved to 6.18 in mid-2026.
- **Nobody misconfigures it.** Rancher Desktop has many user-visible settings (engine, VM type,
  Rosetta, …). Silicon Harbor would have to detect and repair every one that matters.

## Constraints

- **Windows 11:** Windows 10 is no longer in the fleet. Everyone has admin rights, so turning on
  Windows features once is fine.
- **macOS:**
  - Tahoe (26) and later. Sequoia does not need to be supported.
  - Intel Macs are still in the fleet. Tahoe is their last macOS, with security updates until about
    fall 2028 (not confirmed by Apple).
- **Linux:** mostly Fedora, some Ubuntu and openSUSE.
- **x86 on Apple Silicon:** today's dev containers are x86 AlmaLinux 8 and must keep working. Later
  we move gradually to arm AlmaLinux containers that still contain some x86 binaries, so the VM
  needs per-binary x86 translation.
- **Effort:** use existing tools. Calling a few commands is fine; building our own Rancher Desktop
  is not.
- **Gradual move from Dev Containers:** many users run VS Code Dev Containers on Rancher Desktop
  today and move to Silicon Harbor gradually. Both must work side by side on one computer for a
  while. No backwards compatibility with older Silicon Harbor versions is needed.
- **No WSL interop needed:** calling Windows binaries from Linux doesn't matter.
  - Image pulls run the client (`docker.exe` or `podman.exe`) on the host, which calls the
    credential helpers there.
  - Dev containers get their credentials from Devsy and the credential sidecar.

## What we found out

### Podman on each platform

- **Linux:**
  - Rootless Podman runs alongside Docker CE, as long as `podman-docker` is not installed: it takes
    `/usr/bin/docker`, sets `DOCKER_HOST` for every login and links `/run/docker.sock` to rootful
    Podman.
  - Rootful Podman loses outbound networking while Docker runs (netavark's nftables rules versus
    Docker's drop policy); Podman 6 removed the workaround.
  - Rootless Podman cannot checkpoint.
- **Windows:**
  - `podman machine` defaults to WSL; Hyper-V has been available since Podman 4.8.
  - Podman 6 (June 2026):
    - Starting and stopping Hyper-V machines no longer needs admin rights.
    - `podman system hyperv-prep` lets an admin prepare a computer.
    - `podman machine os update` works only on Hyper-V.
  - Podman's WSL and Hyper-V machines cannot run at the same time.
  - The WSL path has had recurring start hangs through 6.2.x. The Devsy fork's own Windows CI
    needed watchdogs for it.
- **macOS:**
  - Podman 6 defaults to libkrun, which cannot use Rosetta (also not allowed by its license).
  - `applehv` (VZ) can use Rosetta, but only opt-in (`rosetta = true` in `containers.conf`).
    Podman declined to make it the default because Rosetta crashes with current guest kernels on
    Sequoia; Tahoe has Apple's fix.
  - Podman Desktop's documentation still says Rosetta is on by default, which is outdated.
- **Intel Macs:** Podman 6 dropped them. Podman 5.8 gets security and critical fixes until the
  second week of June 2027. Podman Desktop ships Podman 5.8 for Intel and Podman 6 for Apple
  Silicon until then.
- **Podman Desktop:**
  - Adds onboarding, an updater for Podman, managed and locked settings
    (`%PROGRAMDATA%\Podman Desktop\`, `/Library/Application Support/io.podman_desktop.PodmanDesktop/`),
    CA sync and a Docker context per machine.
  - It has no command-line tool or API that another app could drive; it calls `podman` itself.
  - It shows machines created with the command line.

### Devsy and Silicon Harbor with Podman

- **Devsy decides between Docker and Podman** by running `<DOCKER_PATH> --version`.
  - With `DOCKER_PATH=podman` it uses its Podman paths: `--userns=keep-id`, builds with
    `podman buildx build` (Buildah), the workspace chown, and starting `podman machine` or
    `podman.socket`.
  - The `docker` CLI pointed at Podman's socket does not work: Devsy treats it as Docker, and
    builds need BuildKit, which Podman's API does not offer.
- **Our fork's credential sidecar and clone-into-volume** only work with a provider named
  `docker`. With provider `docker` and `DOCKER_PATH=podman` they run, but need testing:
  - `--network container:` together with keep-id (rootless);
  - the iptables redirect;
  - `--tmpfs …:uid=`;
  - `container inspect` returning the image name with a `localhost/` prefix;
  - `version {{.Server.Arch}}`.
- **The bootstrap container for clone-into-volume** ships the `docker` CLI and mounts
  `/var/run/docker.sock`; it needs a Podman variant.
- **Silicon Harbor:** the engine-specific code is the requirement checks and installers
  (`container-engine.ts` with `rdctl`, `moby-engine`, the `docker` group), the error rules in
  `devsy/errors.ts`, PATH handling in `devsy/env.ts`, user texts and docs, and about a dozen test
  files.

### Rancher Desktop's direction

- **1.x** is maintained (1.25.0, November 2026); no end of life is announced.
- **2.0** is a rewrite in alpha (Alpha 3, November 2026, no release date):
  - Lima on every platform; on Windows Lima's `wsl2` driver, so still WSL's kernel.
  - An openSUSE guest; moby, and containerd again.
  - A new daemon `rdd` instead of `rdctl`, new paths and context names.
  - No migration from 1.x, no locked settings yet.
- For us, 2.0 is a new integration either way, and it is not Podman.

### Hyper-V and HCS on Windows

Both run on the Windows hypervisor and boot a VM with its own kernel.

- **Hyper-V (VMMS):** the full VM manager behind Hyper-V Manager. VMs persist and are visible
  there. Podman's `hyperv` machines use it through libhvee.
- **HCS:** a lower-level API that starts VMs from a description each time. WSL2, Windows Sandbox
  and Windows containers use it.
  - Lima 2.3 (November 2026) added an experimental `hcs` driver: Windows 11 x86 only, membership in
    Hyper-V Administrators, no shared folders, no automatic port forwarding, one VM at a time.
  - Rancher Desktop 2.0 is moving to Lima 2.3, but doesn't use `hcs` yet as far as we can tell.

### x86 on Apple Silicon

- **Rosetta for Linux VMs is not being phased out.**
  - Apple's phase-out applies to Rosetta for Mac apps: fully available through macOS 27, then only a
    subset for older games.
  - For Linux VMs, macOS 27 builds Intel binary translation into macOS itself.
  - An Apple engineer wrote in June 2026: "No, Rosetta for Linux is not planned for deprecation."
    That is a forum reply, not a statement in the docs.
- **Rosetta works only through Apple's Virtualization framework (VZ):** Lima `vz`, Rancher Desktop
  with VZ, Podman `applehv`. Lima can also save translated binaries (Rosetta AOT caching).
- **Open-source alternatives**, registered the same way in the VM's kernel:

  | Translator | License | Notes | Reported speed |
  | --- | --- | --- | --- |
  | QEMU user mode | GPL | Mature, supports AVX2 | Roughly 2–5× slower than native |
  | FEX-Emu | MIT | Used by Valve and Fedora Asahi | Reports from 13% to about 35% slower than native |
  | Box64 | MIT | Passes common library calls (libc, libstdc++, …) to the native arm64 versions | 27–53% of native on 7-Zip and dav1d (2022) |

  - FEX uses Apple Silicon's hardware x86 memory ordering where the kernel offers it. Whether it
    gets that inside a VZ VM is unknown.
  - Box64's library pass-through could simplify mixed containers.
  - None of these numbers is for our workloads.
- **Mixed containers** (arm AlmaLinux with some x86 binaries):
  - The translator works per process, so a process is entirely x86 or entirely arm. Plugins, JNI
    libraries and Python extensions must match their program.
  - RHEL-family systems keep both architectures' libraries in `/usr/lib64`, so `dnf` cannot install
    x86 libraries next to arm ones.
  - Options:
    - self-contained x86 binaries;
    - an x86 library tree under `/opt/x86_64`, with the binaries pointed at it via
      `patchelf --set-interpreter/--set-rpath` or a wrapper;
    - `QEMU_LD_PREFIX` for QEMU only;
    - Box64.
- **AVX:**
  - Rosetta reportedly gives Linux programs no AVX or AVX2. RHEL 8/9 x86 binaries don't need it.
  - RHEL 10 x86 images require x86-64-v3 (AVX2) and fail under Rosetta.
  - Binaries that need AVX can be run through `qemu-x86_64` explicitly.
- **The translator is a property of the VM, not of the container image.** Switching from Rosetta to
  FEX or QEMU would not change the dev container images.

## Options

### A. Stay on Rancher Desktop (Docker CE on Linux)

- **For it:**
  - Reliable.
  - Supports Intel Macs.
  - Dev Containers users share the same engine without friction.
- **Against it:**
  - No Podman, so no checkpointing.
  - WSL's kernel on Windows.
  - Users can change its settings, which we have to detect.
  - Different engines on Linux and Windows/macOS.
  - The 2.0 rewrite means a new integration anyway.

### B. Podman Desktop with `podman machine`

- **For it:**
  - An existing app installs and updates Podman.
  - IT can lock some settings.
- **Against it:**
  - No interface Silicon Harbor can control.
  - Its defaults are the opposite of what we need: WSL on Windows, libkrun without Rosetta on Apple
    Silicon.
  - Users can change the machine in its UI. Whether the provider and Rosetta settings can be locked
    is unconfirmed.

### C. `podman machine`, set up by Silicon Harbor

Silicon Harbor installs Podman (Windows MSI, macOS pkg) and creates its own named machine with fixed
settings:

- Hyper-V on Windows;
- `applehv` with Rosetta on macOS;
- rootful;
- the host's CA certificates imported (`--import-native-ca`).

It checks the machine on every start (`podman machine inspect`) and repairs it if needed. Devsy runs
with `DOCKER_PATH=podman` and the machine's connection. Podman Desktop stays optional and shows the
same machine.

- **For it:**
  - Podman everywhere, with checkpointing.
  - Our own kernel on Windows: Fedora CoreOS with a current Fedora kernel. A custom image is
    possible with `--image`.
  - One setup.
  - Only a handful of commands, comparable to today's `rdctl` calls.
- **Against it:**
  - Intel Macs only get Podman 5.8 until June 2027.
  - Rosetta has to be switched on explicitly, and upstream doesn't test it by default.
  - Hyper-V is less tested than Podman's WSL path.
  - Whether it runs alongside Rancher Desktop's WSL VM is untested.

### D. Lima, set up by Silicon Harbor, with Podman inside

Silicon Harbor ships a Lima template (guest OS, Podman, binfmt translators) and runs `limactl`.

- **For it:**
  - Full control over the guest OS, kernel and translators (Rosetta with AOT caching, FEX).
  - Supports Intel Macs.
  - Linux via QEMU.
- **Against it:**
  - On Windows, the own-kernel driver (`hcs`) is experimental; otherwise WSL2 with Microsoft's
    kernel.
  - More of our own code: the template, provisioning and socket forwarding. Probably a few thousand
    lines, not a Rancher Desktop.

### E. The same VM on Linux (combines with C or D)

Run Podman in a VM on Linux too (`podman machine` uses QEMU there) instead of on the host.

- **For it:**
  - The same kernel, rootful Podman, checkpointing and UID behaviour on all three platforms.
  - Docker CE on the host doesn't interfere.
- **Against it:**
  - A VM on Linux.
  - Volumes instead of bind mounts. We already use volumes on Windows and macOS.

### Comparison

| | A Rancher Desktop | B Podman Desktop | C podman machine | D Lima |
| --- | --- | --- | --- | --- |
| Podman, checkpointing | no | yes | yes (rootful) | yes |
| One setup on all platforms | no | partly | yes (with E) | yes, Windows weak |
| Own kernel on Windows | no (WSL) | if Hyper-V is picked | yes (Hyper-V) | experimental (`hcs`) |
| Users can't misconfigure | no | no | yes (own machine, checked) | yes |
| x86 on Apple Silicon | Rosetta | default without Rosetta | Rosetta, switched on | Rosetta, AOT cache, FEX possible |
| Intel Macs after June 2027 | yes | no | no | yes |
| Our effort | small (exists) | small, but fighting defaults | small | medium |
| Alongside Rancher Desktop during the move | – | yes | to be tested | yes |

## Recommendation

**C, probably with E.** It is the only option that brings Podman, our own kernel on Windows, one
setup, and a configuration users can't break, without building a VM manager. D is the fallback if
Hyper-V disappoints, or once Lima's `hcs` driver matures.

## Open questions

1. **Intel Macs after June 2027:** keep running the unsupported Podman 5.8 until they leave the
   fleet in 2028, or use D only there? The second breaks "one setup".
2. **Linux on the host or in a VM (E)?** Rootless Podman on the host cannot checkpoint.
3. **Spike for C.** On a Windows 11 computer, a Tahoe Mac, and Linux (`podman machine` with QEMU),
   check:
   - checkpoint and restore of a dev container in the machine (CRIU in the machine image);
   - the Landlock ABI version of the machine's kernel;
   - Rosetta active in an `applehv` machine (`/proc/sys/fs/binfmt_misc/rosetta`);
   - one build and one test run each under native arm, Rosetta, QEMU and, if possible, FEX;
   - our credential sidecar and clone-into-volume with `DOCKER_PATH=podman`;
   - builds of our own and a few team Dockerfiles with Buildah;
   - `credHelpers` from `~/.docker/config.json` for image pulls;
   - the Hyper-V machine running at the same time as Rancher Desktop's WSL VM, and the `applehv`
     machine next to Rancher Desktop's VM.
4. **Mixed containers:** prototype an arm AlmaLinux 8 image with an x86 library tree and
   `patchelf`, and a Box64 variant.

## Sources

- Podman:
  [6.0 release notes](https://newreleases.io/project/github/podman-container-tools/podman/release/v6.0.0),
  [4.8 release notes](https://github.com/podman-container-tools/podman/releases/tag/v4.8.0),
  [releases](https://github.com/podman-container-tools/podman/releases),
  [Re-enable Rosetta (machine-os #212)](https://github.com/containers/podman-machine-os/issues/212),
  [Rosetta off by default (container-libs #798)](https://github.com/containers/container-libs/pull/798),
  [Podman and Apple Rosetta](https://blog.podman.io/2025/06/podman-and-apple-rosetta/),
  [libkrun default (#27546)](https://github.com/containers/podman/pull/27546),
  [Podman 6 MSI installer](https://blog.podman.io/2026/07/podman-6-new-dual-purpose-msi-installer-explained/),
  [Hyper-V file sharing (#29974)](https://github.com/podman-container-tools/podman/issues/29974),
  [Hyper-V next to WSL (#27774)](https://github.com/containers/podman/issues/27774),
  [BuildKit API (#17836)](https://github.com/containers/podman/issues/17836),
  [Fedora netavark nftables known issues](https://www.fedoraproject.org/wiki/Changes/NetavarkNftablesDefault),
  [libhvee](https://github.com/containers/libhvee)
- Podman Desktop:
  [Windows install](https://podman-desktop.io/docs/installation/windows-install),
  [Intel Mac transition](https://podman-desktop.io/blog/intel-mac-podman-6-transition),
  [managed configuration](https://podman-desktop.io/docs/configuration/managed-configuration),
  [settings reference](https://podman-desktop.io/docs/configuration/settings-reference),
  [Rosetta](https://podman-desktop.io/docs/podman/rosetta)
- Rancher Desktop:
  [Welcome to 2.0](https://docs.rancherdesktop.io/blog/welcome-to-rancher-desktop-2/),
  [Installing 2.0](https://docs.rancherdesktop.io/blog/installing-rancher-desktop-2/),
  [2.0 releases](https://github.com/rancher-sandbox/rancher-desktop-2/releases),
  [Lima 2.3 bump (#1174)](https://github.com/rancher-sandbox/rancher-desktop-2/pull/1174),
  [1.x releases](https://github.com/rancher-sandbox/rancher-desktop/releases),
  [Rosetta issue #11481](https://github.com/rancher-sandbox/rancher-desktop/issues/11481)
- Lima:
  [2.3 announcement](https://www.cncf.io/blog/2026/11/08/lima-v2-3-native-on-windows-vmnet-on-linux-and-menu-tui/),
  [HCS driver](https://lima-vm.io/docs/config/vmtype/hcs/),
  [multi-arch](https://lima-vm.io/docs/config/multi-arch/)
- WSL: [kernel 6.18](https://phoronix.com/news/linux-6.18-lts-microsoft-wsl2),
  [nono on WSL2](https://nono.sh/docs/cli/internals/wsl2)
- Apple:
  [Running Intel binaries in Linux VMs](https://developer.apple.com/documentation/virtualization/running-intel-binaries-in-linux-vms),
  [About the Rosetta translation environment](https://developer.apple.com/documentation/apple-silicon/about-the-rosetta-translation-environment),
  [Forum: Rosetta on Linux VMs](https://developer.apple.com/forums/thread/830176),
  [Forum: Rosetta in 2027](https://developer.apple.com/forums/thread/787530)
- Translators:
  [libkrun and Rosetta](https://tnk4on.github.io/libkrun-rosetta/),
  [podman-fex](https://github.com/tnk4on/podman-fex),
  [Fedora Asahi x86 support](https://docs.fedoraproject.org/en-US/fedora-asahi-remix/x86-support/),
  [Box64](https://github.com/ptitSeb/box64),
  [Box86/Box64 vs QEMU vs FEX](https://box86.org/2022/03/box86-box64-vs-qemu-vs-fex-vs-rosetta2/),
  [RAR on arm64](https://gist.github.com/ruario/5050104aed22d066ffc5fb5c62c8f9c9),
  [Factorio native arm64 vs FEX](https://mixed-news.com/en/factorio-native-arm64-build-11-percent-faster-steam-frame/)
- RHEL 10 and x86-64-v3:
  [container compatibility](https://access.redhat.com/support/policy/rhel-container-compatibility),
  [RHEL-33471](https://issues.redhat.com/browse/RHEL-33471)
