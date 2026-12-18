# Container engine: rootless Podman everywhere

Status, December 2026: direction decided, implementation not started. A spike (see the end of this
page) has to confirm the open technical points first.

Today Silicon Harbor runs dev containers on Docker CE (Linux) and on Rancher Desktop with dockerd
(Windows: WSL2; macOS: Lima with VZ and Rosetta). We move to **rootless Podman on every platform**:
on Linux directly on the host, on Windows and macOS in a Podman machine (a Linux VM) that Silicon
Harbor sets up itself. This page records the decisions, the reasons and what we found out.

## Decisions

| Topic                         | Decision                                                                                                                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engine                        | Podman on all platforms                                                                                                                                                                        |
| Windows and macOS             | `podman machine`, created and checked by Silicon Harbor (option C below); Podman Desktop optional                                                                                              |
| Linux                         | Podman directly on the host, no VM (option E not taken for now)                                                                                                                                |
| Rootless or rootful           | Rootless everywhere: laptops, machines and the compute grid use the same UID model                                                                                                             |
| Checkpoints                   | Filesystem snapshots, no process checkpoints (CRIU). See [Snapshots](#snapshots-instead-of-process-checkpoints)                                                                                |
| Source tree on Linux          | Stays a bind mount, so it can be used from the host. Volumes only on Windows and macOS, against slow file sharing. Revisit if bind mounts cause too much trouble                               |
| Storage                       | fuse-overlayfs instead of the kernel overlay; write-heavy folders (home caches, `/tmp`) outside the container's own layer. See [measurements](#measurements-kernel-overlay-and-fuse-overlayfs) |
| OCI runtime                   | crun everywhere, set explicitly in our Podman settings (some distributions ship runc as the default; we had trouble with runc before)                                                          |
| Podman machine on quit        | Keeps running when Silicon Harbor quits (a tray icon may come later)                                                                                                                           |
| Older Silicon Harbor versions | No backwards compatibility, no migration of existing environments                                                                                                                              |
| Compute grid                  | Remote environments on the grid run on its rootless Podman. A custom provider starts them over SSH until a management API exists                                                               |

## Why

- **One setup on every platform.** Corner cases such as UID/GID mapping and file ownership are hard
  enough once. With rootless Podman on laptops, in the machines and on the grid, an environment
  behaves the same wherever it runs.
- **A kernel we choose.** Sandboxing tools inside containers (for example nono with recent Landlock
  versions) needs new kernels. On Windows, WSL2 runs Microsoft's kernel on Microsoft's schedule: WSL
  stayed on 6.6 until 2.7.5 moved to 6.18 in mid-2026. A Podman machine on Hyper-V boots Fedora
  CoreOS with a current Fedora kernel.
- **Nobody misconfigures it.** Rancher Desktop has many user-visible settings (engine, VM type,
  Rosetta, …) that Silicon Harbor has to detect and repair. A Podman machine of our own, created
  with fixed options and checked on every start, has none.
- **The grid runs rootless Podman.** Environments can move between laptops and the grid without a
  change of engine or UID model.
- **No Rancher Desktop to rebuild.** Podman's machine handling is a handful of commands, comparable
  to today's `rdctl` calls.

Process checkpointing was the original reason for Podman. It is no longer needed (see
[Snapshots](#snapshots-instead-of-process-checkpoints)), and the reasons above carry the decision on
their own.

## Constraints

- **Windows 11:**
  - Windows 10 is no longer in the fleet.
  - Everyone has admin rights, so turning on Windows features once is fine.
- **macOS:**
  - Tahoe (26) and later; Sequoia does not need to be supported.
  - Intel Macs are still in the fleet. Tahoe is their last macOS, with security updates until about
    fall 2028 (not confirmed by Apple).
- **Linux:** mostly Fedora, some Ubuntu and openSUSE.
- **Compute grid:** rootless Podman only. The nodes have local disk, subuid ranges and access to the
  container registry.
- **x86 on Apple Silicon:**
  - Today's dev containers are x86 AlmaLinux 8 and must keep working.
  - Later we move gradually to arm AlmaLinux containers that still contain some x86 binaries, so
    the VM needs per-binary x86 translation.
- **Effort:** use existing tools. Calling a few commands is fine; building our own Rancher Desktop
  is not.
- **Gradual move from Dev Containers:** many users run VS Code Dev Containers on Rancher Desktop or
  Docker today and move to Silicon Harbor gradually. Both must work side by side on one computer for
  a while.
- **No WSL interop needed:**
  - Image pulls run the client (`podman` on the host), which calls the credential helpers there.
  - Dev containers get their credentials from Devsy and the credential sidecar; they are
    credential-free themselves.

## Target setup

- **Windows:**
  - Silicon Harbor turns on Hyper-V once (elevated, then a reboot) and runs `podman system hyperv-prep`.
  - It installs a pinned Podman (MSI) and creates its own machine `silicon-harbor` with the Hyper-V
    provider, rootless, with the host's CA certificates imported (`--import-native-ca`), and CPU,
    memory and disk derived from the computer.
- **macOS:**
  - Silicon Harbor installs a pinned Podman (pkg): 6.x on Apple Silicon, 5.8 on Intel Macs.
  - It creates the machine with the `applehv` provider and, on Apple Silicon, Rosetta switched on.
- **Settings:** Silicon Harbor's machine settings live in a config file of ours, passed with
  `CONTAINERS_CONF_OVERRIDE`, so the user's own `containers.conf` stays untouched.
- **Checks:** on every start, Silicon Harbor compares the machine with `podman machine inspect`
  (provider, Rosetta, resources, running, machine OS matching the Podman version) and repairs it. It
  never deletes the machine without asking, because the environments' volumes live in it.
- **Linux:**
  - Rootless Podman on the host.
  - The requirement checks cover Podman's version, crun, subuid/subgid entries (a one-time
    elevated fix for users from the corporate directory) and linger.
  - No group and no daemon.
  - A container store of Silicon Harbor's own, with fuse-overlayfs, so the user's default store
    (and Fedora's Toolbx containers in it) is never reset. See
    [requirements.md](requirements.md#podman-settings-linux).
- **Devsy:** uses its `podman` provider with an absolute `PODMAN_PATH`. On Windows and macOS,
  `CONTAINER_CONNECTION` points it to our machine.
- **Side by side with other tools:** Rancher Desktop, Docker and the user's own Podman machines are
  not touched. Rootless Podman on Linux is not affected by Docker CE's firewall rules.

## What we found out

### Podman on each platform

- **Linux:**
  - Rootless Podman runs alongside Docker CE, as long as `podman-docker` is not installed: it takes
    `/usr/bin/docker`, sets `DOCKER_HOST` for every login and links `/run/docker.sock` to rootful
    Podman.
  - Fedora Workstation ships Podman, because Toolbx needs it.
- **Windows:**
  - `podman machine` defaults to WSL; Hyper-V has been available since Podman 4.8.
  - Podman 6 (June 2026):
    - Starting and stopping Hyper-V machines no longer needs admin rights.
    - `podman system hyperv-prep` lets an admin prepare a computer.
    - `podman machine os update` works only on Hyper-V.
  - Podman's WSL and Hyper-V machines cannot run at the same time.
  - The WSL path has had recurring start hangs through 6.2.x. The Devsy fork's own Windows CI needed
    watchdogs for it.
- **macOS:**
  - Podman 6 defaults to libkrun, which cannot use Rosetta (also not allowed by its license).
  - `applehv` (VZ) can use Rosetta, but only opt-in (`rosetta = true` in `containers.conf`). Podman
    declined to make it the default because Rosetta crashes with current guest kernels on Sequoia;
    Tahoe has Apple's fix.
  - Podman Desktop's documentation still says Rosetta is on by default, which is outdated.
- **Intel Macs:** Podman 6 dropped them. Podman 5.8 gets security and critical fixes until the
  second week of June 2027. Podman Desktop ships Podman 5.8 for Intel and Podman 6 for Apple
  Silicon until then.
- **Podman Desktop:**
  - Adds onboarding, an updater for Podman, managed and locked settings, CA sync and a Docker
    context per machine.
  - It has no command-line tool or API that another app could drive; it calls `podman` itself.
  - It shows machines created with the command line.
  - Its defaults (WSL on Windows, libkrun without Rosetta on Apple Silicon) are the opposite of
    what we need, which is why Silicon Harbor creates the machine itself.

### Rootless Podman

- **Start delay with keep-id:**
  - Rootless Podman cannot use the kernel's ID-mapped mounts. With `--userns=keep-id` it copies a
    container image once per mapping and changes the owner of every file.
  - Reported first starts: 3 minutes for a 2.36 GB image (then 222 ms), 144 s elsewhere.
  - The copy is reused while the mapping stays the same, so with keep-id the cost hits the first
    start of each new or rebuilt container image, not every start. It also takes extra disk space.
  - A recent fix in Podman's storage library (container-libs #1022) corrects a check that wrongly
    ruled out ID-mapped image layers for rootless users. Whether that helps in practice is
    unconfirmed.
- **Mitigations:**
  - **Warm-up:** right after a build or pull, start a throwaway container with the same mapping, in
    the background.
  - **fuse-overlayfs:** maps users at runtime without copying. File access to the container image
    gets slower through FUSE, but most file access in a dev container goes to the source tree
    (bind mount or volume) and the container's own changes, not to the base image. Switching
    requires `podman system reset`.
  - **Root in the container without keep-id:** no copy, because container root is the host user.
    Changes our container image conventions, so only a fallback.

#### Measurements: kernel overlay and fuse-overlayfs

Measured in December 2026 on one Linux laptop:

- **Setup:**
  - Rootless Podman 6.2.1 with runc.
  - Storage on ext4, which has no reflink.
  - A test image of 861 MB: AlmaLinux 8 with gcc/g++, Java 17, Python 3.11, and a user with sudo.
- **Method:** start times were measured once per variant. The file-access figures are averages of
  three runs, alternating between the two storage variants.

| Start and disk                        | Kernel overlay            | fuse-overlayfs |
| ------------------------------------- | ------------------------- | -------------- |
| First start with keep-id              | 9.3 s                     | 0.6 s          |
| Further starts                        | 0.3–0.45 s                | 0.6–0.7 s      |
| Disk after the first keep-id start    | doubled (922 → 1829 MB)   | unchanged      |
| After a rebuild with one small change | another 9.4 s and +900 MB | no cost        |

Podman maps the whole image, not individual layers. With the kernel overlay, every new or rebuilt
image costs about 10 s per GB (on ext4) and the same amount of disk again, until old images are
removed.

| File access in the container                            | Kernel overlay | fuse-overlayfs | Difference                                      |
| ------------------------------------------------------- | -------------- | -------------- | ----------------------------------------------- |
| Reading all of `/usr`, already cached                   | 0.25 s         | 1.6 s          | about 6× slower                                 |
| Compiling C++ 10 times                                  | 17.9 s         | 19.3 s         | +8%                                             |
| Python imports 20 times                                 | 1.53 s         | 1.89 s         | +24%                                            |
| `java -version`, `rpm -qa`, stat of the root filesystem | –              | –              | no clear difference                             |
| 20,000 small files in the container's own layer         | 1.1 s          | 6.3 s          | about 5.7× slower                               |
| 20,000 small files in a bind mount                      | 0.9 s          | 1.4 s          | +50%, unexplained (these don't go through FUSE) |
| 1 GB written to the container's own layer               | 2.6 s          | 3.4 s          | about +30%, noisy                               |
| 1 GB written to a bind mount                            | 1.1 s          | 1.3 s          | noise                                           |

**Decision:** fuse-overlayfs.

- **What it removes:** the start delay, the doubled disk use and the cost of every rebuild.
- **What it costs:**
  - Moderate for typical tool work: compiling +8%, Python +24%.
  - High only for many writes into the container's own layer.
- **What we do about that:** keep those writes out of the layer. Our dev containers already do
  most of it:
  - their `devcontainer.json` puts `/home` and the important caches into named volumes;
  - the source tree is a bind mount or volume anyway;
  - what remains in the layer is mainly package installs at runtime and `/tmp`.

**Caveats:**

- One machine and one file system; the test image is smaller than typical dev container images.
- Only about 2 GB of free RAM during the test.
- On btrfs (Fedora's default), the kernel overlay's copy might be cheaper; not measured.
- Inside the Podman machines on Windows and macOS, the numbers can differ.
- **Other differences from Docker:**
  - A default limit of 2048 processes per container.
  - Fewer default capabilities (no `AUDIT_WRITE`, `MKNOD`, `NET_RAW`).
  - Containers stop at logout unless linger is on; Devsy already warns about that.
  - Services on the host that listen only on 127.0.0.1 are not reachable from containers.
  - Rootless storage does not work on NFS.
  - Users from SSSD/AD often have no subuid ranges.

### Devsy and Silicon Harbor with Podman

- **Devsy decides between Docker and Podman** by running `<PODMAN_PATH> --version`. For Podman it
  builds with `podman buildx build` (Buildah), adds `--userns=keep-id`, chowns the workspace, and
  starts `podman machine` or `podman.socket`.
- **The `docker` CLI pointed at Podman's socket does not work:** Devsy treats it as Docker, and
  builds need BuildKit, which Podman's API does not offer.
- **Fixes needed in our fork** (marked ✔ where the Linux spike confirmed them; the spike patches
  are on the fork's local branch `podman-spike`):
  - The credential sidecar, clone-into-volume and the bootstrap container only work with a
    provider named `docker`. They should check the driver instead. ✔ (the spike used the `docker`
    provider with `DOCKER_PATH=podman`)
  - Where Docker and Podman differ, the fork uses a form both accept, and branches on the engine
    only where none exists:
    - the architecture query: Podman's `version` has no `Server.Arch`. `info --format '{{json .}}'`
      works on both: Docker answers `Architecture`, Podman `host.arch` ✔;
    - Podman doesn't know `--tmpfs …:uid=101,gid=101`, Docker doesn't know `U`.
      `--tmpfs /run/credential-proxy:mode=1777` works on both. Only uid 101 runs in the proxy
      container and writes with `umask 077`, so its files are 0600 regardless ✔;
    - image names with a `localhost/` prefix: not a problem in the spike;
    - error texts.
  - **Rootless, the holder, the proxy and the dev container must share one user namespace** ✔.
    A keep-id container that joins another container's network namespace can't mount `/sys`
    ("operation not permitted" with runc). The holder starts with keep-id; proxy, redirect and dev
    container join it with `--userns container:<holder>`. Podman's pods would do the same.
  - **The dev container must also join the holder's UTS namespace** (`--uts container:<holder>`) ✔.
    Docker shares the host name with `--network container:`, Podman doesn't.
  - Docker rejects both `container:` forms. It doesn't need them: rootful Docker gives containers
    no user namespace of their own. So these two go into Devsy's existing keep-id path for
    Podman.
  - **Podman lists tmpfs mounts only in `HostConfig.Tmpfs`, not in `Mounts`** ✔. Devsy then misses
    the `/run/secrets` tmpfs and recreates the dev container on every `up` with secrets. Docker
    uses `HostConfig.Tmpfs` too, for `--tmpfs` mounts, so Devsy reads both fields for either
    engine.
  - Devsy adds keep-id when the _local_ user isn't root (`os.Getuid() != 0`). This only mattered
    for rootful machines; with rootless everywhere it gives the right answer on every platform, so
    it stays.
  - Devsy's preflight starts the default machine, not the one of the active connection.
  - The bootstrap container for clone-into-volume ships the `docker` CLI and mounts
    `/var/run/docker.sock`. It needs `podman-remote` and the engine's socket path.
  - Podman's "engine unreachable" messages need the same error code as Docker's.
- **Silicon Harbor:** the engine-specific code is:
  - the requirement checks and installers (`container-engine.ts` with `rdctl`, `moby-engine`, the
    `docker` group);
  - the error rules in `devsy/errors.ts`;
  - PATH handling in `devsy/env.ts`;
  - user texts and docs, and about a dozen test files.

### Rancher Desktop's direction

- **1.x** is maintained (1.25.0, November 2026); no end of life is announced.
- **2.0** is a rewrite in alpha (Alpha 3, November 2026, no release date):
  - Lima on every platform; on Windows Lima's `wsl2` driver, so still WSL's kernel.
  - An openSUSE guest; moby and containerd, no Podman.
  - A new daemon `rdd` instead of `rdctl`, new paths and context names.
  - No migration from 1.x, no locked settings yet.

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

  | Translator     | License | Notes                                                                         | Reported speed                                   |
  | -------------- | ------- | ----------------------------------------------------------------------------- | ------------------------------------------------ |
  | QEMU user mode | GPL     | Mature, supports AVX2                                                         | Roughly 2–5× slower than native                  |
  | FEX-Emu        | MIT     | Used by Valve and Fedora Asahi                                                | Reports from 13% to about 35% slower than native |
  | Box64          | MIT     | Passes common library calls (libc, libstdc++, …) to the native arm64 versions | 27–53% of native on 7-Zip and dav1d (2022)       |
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

## Snapshots instead of process checkpoints

Use cases:

1. **CI failure to laptop.** A test fails in CI; the user opens the job's state in an environment
   on their laptop and continues debugging.
2. **Continue on a remote machine.** Move a running environment from the laptop to a bigger machine
   (or the grid), for example while the laptop is shut down.
3. **Hand over to a colleague.** Snapshot a development or debugging session and send it to a
   colleague.

**What a snapshot contains:**

| Part                                  | Where it lives                               | Captured by                                            |
| ------------------------------------- | -------------------------------------------- | ------------------------------------------------------ |
| Container image                       | Registry                                     | Referenced, not copied                                 |
| Changes to the container's filesystem | The container's writable layer               | `podman commit` (pauses briefly, makes an image layer) |
| Source tree                           | Volume (Windows/macOS) or bind mount (Linux) | `podman volume export`, or a tar of the host folder    |
| Configuration                         | devcontainer.json, origin                    | Metadata                                               |
| Running processes                     | Memory, open files, connections              | Only CRIU; not captured                                |
| Credentials                           | Sidecar, `/run/secrets`                      | Never captured; the container is credential-free       |

**Why filesystem only:**

- Filesystem snapshots cover use cases 1 and 3 and most of 2. They work rootless and with any
  engine, and across platforms: an x86 snapshot runs on a Mac under Rosetta.
- Process checkpoints (CRIU) add a lot of work for little extra value:
  - Podman checkpoints only rootful containers, and restores only rootful.
  - A checkpoint needs the same architecture and a compatible CPU. Checkpoints from Apple Silicon
    can't move to x86; processes running under Rosetta can't move at all.
  - Volumes travel with a checkpoint, bind mounts don't.
  - GUI programs using X11 forwarding die when their display connection to the laptop breaks.
  - Restoring someone else's checkpoint runs their process memory under a privileged engine; CRI-O
    reportedly dropped container restore over exactly that trust problem.
  - Kubernetes can checkpoint (kubelet API, beta since 1.30) but not restore.
- **DMTCP**, as used by Apptainer, checkpoints processes without root. It's experimental in
  Apptainer, needs programs to be started under DMTCP from the beginning, and isn't a fit for whole
  dev environments.

**Format and flow (sketch, a feature of its own):**

- An OCI artifact in the company registry: a layer with the container's changes, a layer with the
  source tree, and metadata (container image, devcontainer config, commit, origin).
- Personal data that doesn't belong in a snapshot: shell history, and personal files in the home
  directory. The git identity could be injected like the credentials, so it never ends up in the
  container.
- Silicon Harbor gets "Share snapshot" and "Open snapshot".
- **CI:** doesn't run in containers yet. When it moves into containers, its jobs run in the same dev
  container as the laptops, with the workspace in a volume. A failed job publishes a snapshot.

## Options considered

|                            | A Rancher Desktop | B Podman Desktop             | C podman machine (chosen)  | D Lima                           |
| -------------------------- | ----------------- | ---------------------------- | -------------------------- | -------------------------------- |
| Podman                     | no                | yes                          | yes                        | yes                              |
| One setup on all platforms | no                | partly                       | yes                        | yes, Windows weak                |
| Own kernel on Windows      | no (WSL)          | if Hyper-V is picked         | yes (Hyper-V)              | experimental (`hcs`)             |
| Users can't misconfigure   | no                | no                           | yes (own machine, checked) | yes                              |
| x86 on Apple Silicon       | Rosetta           | default without Rosetta      | Rosetta, switched on       | Rosetta, AOT cache, FEX possible |
| Intel Macs after June 2027 | yes               | no                           | no                         | yes                              |
| Our effort                 | small (exists)    | small, but fighting defaults | small                      | medium                           |

- **A. Stay on Rancher Desktop:**
  - Reliable, supports Intel Macs.
  - But no Podman, WSL's kernel, settings users can change, a different engine on Linux, and the
    2.0 rewrite means a new integration anyway.
- **B. Podman Desktop:**
  - No interface Silicon Harbor can control.
  - Its defaults are the opposite of what we need, and users can change the machine in its UI.
- **D. Lima with Podman inside:**
  - Full control over the guest and translators, and supports Intel Macs.
  - But only an experimental driver for its own kernel on Windows, and more of our own code. It
    stays the fallback if Hyper-V disappoints.
- **E. Podman in a VM on Linux too:**
  - Not taken for now. With rootless everywhere, its main argument (checkpointing on Linux) is
    gone.
  - It remains an option if we want to control the kernel on Linux as well.

## Open questions

1. **Intel Macs after June 2027:** keep running the unsupported Podman 5.8 until they leave the
   fleet in 2028, or use Lima (D) only there? The second breaks "one setup".
2. **`/tmp`:** whether it should go on tmpfs too, and whether the user docs for repositories
   should recommend volumes for `/home` and caches to every team.
3. **Grid provider:** how Devsy starts and reaches environments on grid nodes over SSH. Upstream
   DevPod had a separate SSH provider that may be a starting point (not checked).

## Spike

**On Linux: done (December 2026).**

- **Setup:**
  - Devsy built from `main-fork`, rootless Podman 6.2.1 with runc and fuse-overlayfs, openSUSE
    Tumbleweed.
  - Devsy's home and Podman's storage were isolated.
  - A stand-in for the teams' dev containers: AlmaLinux 8, a user with sudo, `/home` and a cache in
    named volumes, a setup step writing files as the user and as root.
- **Start delay and file access:** see [measurements](#measurements-kernel-overlay-and-fuse-overlayfs).
- **`workspace up` with the `podman` provider works unchanged.**
  - First `up` including the image build: 1 min 34 s. A stopped environment starts in 2.9 s.
    With crun: 1 min 29 s (including the base container image download), 1.9 s for a stopped
    environment, 1.5 s for an `up` without changes, which keeps the container.
  - keep-id is active: files written by the container user, and files from the host, have the
    right owner on both sides. The volumes for `/home` and the cache too.
  - Files written as root in the container belong to the first subuid (100000) on the host. With
    Docker they belong to root. Either way the user can delete them but not edit them;
    `podman unshare chown` fixes the owner without sudo.
  - Each container gets Podman's default limit of 2048 processes.
- **Builds with Buildah** handled the BuildKit syntax in the stand-in's Dockerfile:
  `# syntax=docker/dockerfile:1`, `RUN --mount=type=cache` and a heredoc.
- **Credential sidecar:** the e2e test (`sidecar-e2e.test.ts`) can now run against Podman with
  `SH_E2E_ENGINE=podman`.
  - With the spike patches all 8 tests pass rootless: placeholders only, the iptables redirect and
    token swap, renewals, a restarted sidecar, the quiet `up` that keeps the container, and deletion.
  - Against Docker they still pass too, and Devsy's own unit tests pass.
  - The patches are listed under [Devsy and Silicon Harbor with Podman](#devsy-and-silicon-harbor-with-podman).
- **`credHelpers`:** Podman calls credential helpers from a Docker config, via `DOCKER_CONFIG` as
  well as via `REGISTRY_AUTH_FILE`. Silicon Harbor's `icr.io` entry keeps working.
- **crun** (1.31, set with `CONTAINERS_CONF_OVERRIDE`, as Silicon Harbor will do): the `up` run
  and the sidecar test repeated with the common-syntax patches. All 8 sidecar tests pass, keep-id
  ownership is unchanged, and each container reports `crun` as its runtime. The snapshot was
  only tested with runc.
- **Filesystem snapshot:**
  - `podman commit` plus an export of the `/home` volume and the source tree (taken from inside
    the container, with the container's owners).
  - Opening it as a new environment took 3.1 s. Packages installed at runtime, home, cache and
    uncommitted changes were all there.
  - `podman commit` takes too much:
    - dnf's package metadata (279 MB of a 482 MB layer);
    - the copied RPM database;
    - Devsy's runtime files (`/var/devsy`, an SSH agent socket under `/tmp/devsy-0`).

    The snapshot feature should build its layer from `podman diff` with exclusions instead.
  - The `/home` export contains `.bash_history` and `.ssh`, so it needs filtering.
  - `devcontainer.json` files with fixed volume names (`source=…-home`) make two environments from
    one repository share their `/home`. Volume names should include `${devcontainerId}`.
- **Not tested on Linux:**
  - Clone-into-volume (used only on Windows and macOS; its bootstrap container mounts
    `/var/run/docker.sock`, which rootless Podman doesn't have).
  - A host user ID other than 1000, as with corporate logins.

**Still open on Linux:**

- Our real dev container (a few GB) with its real `devcontainer.json`: a typical build and test
  run.
- On a Fedora machine (btrfs): repeat the measurements and the sidecar test.

**On a Tahoe Mac and a Windows 11 computer (later):**

- Machine creation and checks as Silicon Harbor would run them.
- Rosetta active in the `applehv` machine (`/proc/sys/fs/binfmt_misc/rosetta`), plus one build and
  one test run under native arm, Rosetta and QEMU.
- The Landlock ABI version of the machine's kernel.
- The machine running alongside Rancher Desktop.

**Mixed containers:** prototype an arm AlmaLinux 8 image with an x86 library tree and `patchelf`,
and a Box64 variant.

## Implementation

- **Devsy fork, phase 1** (`main-fork`, released in `v1.27.1-phw.15`, December 2026):
  - the credential sidecar for every local provider with the docker driver, `podman` included,
    with the provider's engine settings;
  - the engine query, the proxy's tmpfs and the mount lookup in forms Docker and Podman both
    accept;
  - under rootless Podman (`host.security.rootless` from the same query), the holder starts with
    keep-id and every container that joins it shares its user and UTS namespaces;
  - the preflight starts the machine of `CONTAINER_CONNECTION`, never another one;
  - the linger warning only on Linux hosts;
  - an unreachable Podman gets the `docker_daemon_unreachable` code.

  The sidecar e2e test passes against rootless Podman (`podman` provider, crun) and Docker.
- **Devsy fork, Windows and macOS** (`main-fork`, pre-release `v1.27.1-phw.16-rc1`):
  - keep-id is decided by whether the engine is rootless (`info {{.Host.Security.Rootless}}`),
    not by Devsy's own user: inside the volume-clone container Devsy runs as root while the
    engine is rootless;
  - clone-into-volume with the `podman` provider: the bootstrap container gets the engine's API
    socket (its path as the engine reports it, so inside a machine the machine's) with SELinux
    labels disabled, and the nested agent uses `podman-remote` (now in the bootstrap image).

  Tested through a rootless Podman machine on Linux (QEMU, no shared host folders, reached with
  `CONTAINER_CONNECTION`), as a stand-in for Windows and macOS: clone into a volume, the dev
  container with keep-id and only named volumes, the files owned by the container user, delete
  releasing the volume.
- **Silicon Harbor, Linux:** the container engine requirement checks and sets up rootless Podman
  (packages, version, crun, subordinate IDs, linger); Devsy uses the `podman` provider with
  Silicon Harbor's own Podman settings; the `.rpm` depends on podman, crun and fuse-overlayfs. With Devsy `v1.27.1-phw.15-rc2`, the integration test creates, stops, restarts and deletes
  an environment through rootless Podman this way.
- **Silicon Harbor, Windows:** one container engine requirement replaces WSL 2 and Rancher
  Desktop: Podman (pinned MSI, per machine), Hyper-V turned on, the user in Hyper-V
  Administrators (`podman system hyperv-prep`), the machine `silicon-harbor` created with half the
  computer's processors and memory and the host's CA certificates, started automatically. Devsy
  uses the `podman` provider with `CONTAINER_CONNECTION=silicon-harbor` and
  `CONTAINERS_CONF_OVERRIDE` (`provider = "hyperv"`). Not yet tried on a Windows computer.
- **Silicon Harbor, macOS:** the same machine requirement: Podman (pinned pkg; 6.2.1 on Apple
  Silicon, 5.8.11 on Intel Macs), on Apple Silicon Rosetta (`softwareupdate --install-rosetta`),
  the machine `silicon-harbor` with the `applehv` provider and, on Apple Silicon, `rosetta = true`.
  Rancher Desktop and WSL 2 are gone from Silicon Harbor. Not yet tried on a Mac. Open: Podman
  5.8 has no `--import-native-ca`, so on Intel Macs the company CA certificates don't reach the
  machine yet.
- **Found with the test machine, still open:**
  - Builds through a machine ask every credential helper in the Docker config for credentials. One
    helper that fails (a missing `docker-credential-gcloud`, a keyring that can't be reached)
    fails every build, also for images from other registries. Silicon Harbor's `icr.io` entry
    has to work on Windows for that reason.
  - Inside the machine, Podman uses the kernel overlay, not fuse-overlayfs, so the keep-id copy
    per container image applies there. Configuring the machine's storage (for example with
    `podman machine init --playbook`) is still to do.
  - The sidecar e2e test can't run through a machine: its fake servers bind-mount files from the
    host. The credential sidecar through a machine is first tried on Windows.
  - Graphical tools on Windows: Devsy's WSLg support works only with Docker in WSL. With a
    Hyper-V machine, graphical tools from environments need another way to reach the Windows
    desktop (see [x11-open-remote-ssh.md](x11-open-remote-ssh.md)).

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
  [libhvee](https://github.com/containers/libhvee)
- Rootless:
  [keep-id copy and chown (#24118)](https://github.com/containers/podman/discussions/24118),
  [podman-run: `idmap` rootful only](https://docs.podman.io/en/v5.6.1/markdown/podman-run.1.html),
  [ID-mapped lower layers probe (container-libs #1022)](https://github.com/podman-container-tools/container-libs/pull/1022),
  [fuse-overlayfs (#17933)](https://github.com/containers/podman/issues/17933),
  [slow first start (outrig #284)](https://github.com/tgockel/outrig/issues/284),
  [slow first start (scion #7155)](https://github.com/GoogleCloudPlatform/scion/issues/7155)
- Checkpoints:
  [rootless checkpoint (#8421)](https://github.com/podman-container-tools/podman/issues/8421),
  [CRIU and seccomp (#3244)](https://github.com/checkpoint-restore/criu/issues/3244),
  [KEP-5823 pod-level checkpoint/restore](https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/5823-pod-level-checkpoint-restore),
  [CRI-O restore unsupported](https://certdirectory.io/blog/cri-o-checkpoint-restore-is-now-unsupported-what-to-do),
  [Apptainer checkpoint feature](https://apptainer.org/docs/user/main/checkpoint.html),
  [SingularityCE on DMTCP](https://groups.google.com/g/singularity-ce/c/4xTgiQm634A)
- Podman Desktop:
  [Windows install](https://podman-desktop.io/docs/installation/windows-install),
  [Intel Mac transition](https://podman-desktop.io/blog/intel-mac-podman-6-transition),
  [managed configuration](https://podman-desktop.io/docs/configuration/managed-configuration),
  [Rosetta](https://podman-desktop.io/docs/podman/rosetta)
- Rancher Desktop:
  [Welcome to 2.0](https://docs.rancherdesktop.io/blog/welcome-to-rancher-desktop-2/),
  [Installing 2.0](https://docs.rancherdesktop.io/blog/installing-rancher-desktop-2/),
  [2.0 releases](https://github.com/rancher-sandbox/rancher-desktop-2/releases),
  [Lima 2.3 bump (#1174)](https://github.com/rancher-sandbox/rancher-desktop-2/pull/1174),
  [1.x releases](https://github.com/rancher-sandbox/rancher-desktop/releases)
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
