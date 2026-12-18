// @vitest-environment node

import { describe, expect, it } from "vitest"
import { ICR_MIN_VERSION } from "../credentials/ibmcloud"
import { machineResources, machineSettings } from "../engine/machine"
import { linuxPodmanSettings } from "../engine/podman"
import { loadManifest, ManifestSchema } from "../installers/manifest"
import {
  linuxPodman,
  nextSubidEntry,
  rancherDesktop,
} from "../requirements/container-engine"
import { credentialHelper } from "../requirements/credential-helper"
import {
  dockerConfigPath,
  hasIcrHelper,
  mergeIcrHelper,
  parseDockerConfig,
} from "../requirements/docker-config"
import { gitCredentials } from "../requirements/git-credentials"
import { BOB_DOWNLOAD_URL, ide } from "../requirements/ide"
import { windowsPodman } from "../requirements/podman-machine"
import { requirementsFor } from "../requirements/registry"
import { versionAtLeast } from "../requirements/types"
import { userBinDir } from "../requirements/user-bin"
import { parseWslVersion, wsl } from "../requirements/wsl"
import { xquartz } from "../requirements/xquartz"
import { FakeHost, fail, fakeContext, ok } from "./fake-host"

const RD_APP = "/Applications/Rancher Desktop.app"
const RD_RDCTL = `${RD_APP}/Contents/Resources/resources/darwin/bin/rdctl`
const RD_DOCKER = `${RD_APP}/Contents/Resources/resources/darwin/bin/docker`
const settingsJson = (engine: string) =>
  ok(JSON.stringify({ containerEngine: { name: engine } }))

describe("registry", () => {
  it("lists the requirements per platform in display order", () => {
    const ids = (p: NodeJS.Platform) => requirementsFor(p).map((r) => r.id)
    expect(ids("darwin")).toEqual([
      "container-engine",
      "xquartz",
      "credential-helper",
      "git-credentials",
      "ide",
    ])
    expect(ids("win32")).toEqual([
      "container-engine",
      "credential-helper",
      "git-credentials",
      "ide",
    ])
    expect(ids("linux")).toEqual([
      "container-engine",
      "credential-helper",
      "git-credentials",
      "ide",
    ])
  })
})

describe("container engine: Rancher Desktop (macOS)", () => {
  const macHost = (commands: Record<string, ReturnType<typeof ok>> = {}) =>
    new FakeHost({
      platform: "darwin",
      dirs: [RD_APP],
      path: { docker: RD_DOCKER },
      commands: {
        "/usr/bin/defaults": ok("1.25.0\n"),
        [`${RD_RDCTL} list-settings`]: settingsJson("moby"),
        [`${RD_DOCKER} info --format {{.ServerVersion}}`]: ok("28.5.1\n"),
        ...commands,
      },
    })

  it("is ok when running with dockerd and docker answers", async () => {
    const status = await rancherDesktop.check(fakeContext(macHost()))
    expect(status).toEqual({
      id: "container-engine",
      title: "Rancher Desktop",
      state: "ok",
      version: "1.25.0",
      detail: "Running with dockerd (moby).",
    })
  })

  it("offers to install when missing, then starts it with dockerd", async () => {
    const host = new FakeHost({ platform: "darwin" })
    const ctx = fakeContext(host, {
      onInstall: () => {
        host.dirs.add(RD_APP)
        host.commands[`${RD_RDCTL} list-settings`] = fail("not running")
        host.commands[
          `${RD_RDCTL} start --container-engine.name=moby --application.start-in-background`
        ] = ok()
        host.commands[`${RD_RDCTL} version`] = ok(
          "rdctl client version: 1.25.0",
        )
      },
    })
    expect(await rancherDesktop.check(ctx)).toMatchObject({
      state: "missing",
      detail: "Not installed. Runs your environments.",
      fix: { label: "Install" },
    })
    await rancherDesktop.fix?.(ctx)
    expect(ctx.installs).toEqual([
      { id: "rancher-desktop", binaryDest: undefined },
    ])
    expect(host.runs).toContain(
      `${RD_RDCTL} start --container-engine.name=moby --application.start-in-background`,
    )
  })

  it("switches a containerd setup to dockerd", async () => {
    const host = macHost({
      [`${RD_RDCTL} list-settings`]: settingsJson("containerd"),
      [`${RD_RDCTL} set --container-engine.name=moby`]: ok(),
    })
    const ctx = fakeContext(host)
    expect(await rancherDesktop.check(ctx)).toMatchObject({
      state: "warn",
      detail:
        "Uses the wrong engine (containerd). Silicon Harbor needs dockerd.",
      fix: { label: "Switch to dockerd" },
    })
    await rancherDesktop.fix?.(ctx)
    expect(host.runs).toContain(`${RD_RDCTL} set --container-engine.name=moby`)
    expect(host.elevatedRuns).toEqual([])
  })

  it("offers to start it when installed but not running", async () => {
    const host = macHost({ [`${RD_RDCTL} list-settings`]: fail("no server") })
    expect(await rancherDesktop.check(fakeContext(host))).toMatchObject({
      state: "warn",
      detail: "Installed, but not running.",
      fix: { label: "Start" },
    })
  })
})

describe("container engine: Rancher Desktop (Windows)", () => {
  const root = "C:\\Users\\dev\\AppData\\Local\\Programs\\Rancher Desktop"
  const bin = `${root}\\resources\\resources\\win32\\bin`

  it("finds the per-user install and checks the engine", async () => {
    const host = new FakeHost({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
      files: { [`${bin}\\rdctl.exe`]: "", [`${bin}\\docker.exe`]: "" },
      commands: {
        [`${bin}\\rdctl.exe version`]: ok("rdctl client version: 1.25.0"),
        [`${bin}\\rdctl.exe list-settings`]: settingsJson("moby"),
        [`${bin}\\docker.exe info --format {{.ServerVersion}}`]: ok("28.5.1"),
      },
    })
    expect(await rancherDesktop.check(fakeContext(host))).toMatchObject({
      state: "ok",
      version: "1.25.0",
    })
  })

  it("is missing without an install", async () => {
    const host = new FakeHost({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
    })
    expect(await rancherDesktop.check(fakeContext(host))).toMatchObject({
      state: "missing",
      fix: { label: "Install" },
    })
  })
})

describe("container engine: Podman (Linux)", () => {
  const fedora = 'NAME="Fedora Linux"\nID=fedora\nVERSION_ID=43\n'
  const PODMAN = "/usr/bin/podman"
  const INFO = `${PODMAN} info --format {{json .}}`
  const LINGER = "loginctl show-user dev --property=Linger --value"
  const info = (runtime = "crun", uidmap = 2) =>
    ok(
      JSON.stringify({
        host: {
          ociRuntime: { name: runtime },
          idMappings: {
            uidmap: Array.from({ length: uidmap }, (_, i) => ({
              container_id: i,
            })),
          },
        },
      }),
    )
  const linuxHost = (
    commands: Record<string, ReturnType<typeof ok>> = {},
    {
      osRelease = fedora,
      installed = ["podman", "crun", "fuse-overlayfs"],
    }: { osRelease?: string; installed?: string[] } = {},
  ) =>
    new FakeHost({
      platform: "linux",
      userName: "dev",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      path: Object.fromEntries(
        installed
          .filter((name) => name !== "fuse-overlayfs")
          .map((name) => [name, `/usr/bin/${name}`]),
      ),
      files: {
        "/etc/os-release": osRelease,
        ...(installed.includes("fuse-overlayfs")
          ? { "/usr/bin/fuse-overlayfs": "" }
          : {}),
      },
      commands: {
        [`${PODMAN} --version`]: ok("podman version 6.2.1\n"),
        [INFO]: info(),
        [LINGER]: ok("yes\n"),
        ...commands,
      },
    })

  it("is ok when Podman runs with crun, subordinate IDs and linger", async () => {
    expect(await linuxPodman.check(fakeContext(linuxHost()))).toEqual({
      id: "container-engine",
      title: "Container engine",
      state: "ok",
      version: "6.2.1",
      detail: "Podman is ready.",
    })
  })

  it("installs the packages on Fedora with one password prompt", async () => {
    const host = linuxHost({}, { installed: ["podman"] })
    const ctx = fakeContext(host)
    expect(await linuxPodman.check(ctx)).toMatchObject({
      state: "missing",
      fix: { label: "Install" },
    })
    await linuxPodman.fix?.(ctx)
    expect(host.elevatedRuns).toEqual([
      "/bin/sh -c dnf install -y podman crun fuse-overlayfs",
    ])
  })

  it("names the missing packages on other distributions", async () => {
    const host = linuxHost(
      {},
      { osRelease: 'ID="opensuse-tumbleweed"\n', installed: ["podman"] },
    )
    const status = await linuxPodman.check(fakeContext(host))
    expect(status).toMatchObject({
      state: "missing",
      detail:
        "Install crun, fuse-overlayfs with your distribution's package manager.",
    })
    expect(status.fix).toBeUndefined()
    await expect(linuxPodman.fix?.(fakeContext(host))).rejects.toThrow(/Fedora/)
  })

  it("offers an update for an old Podman", async () => {
    const host = linuxHost({
      [`${PODMAN} --version`]: ok("podman version 4.9.4"),
    })
    const ctx = fakeContext(host)
    expect(await linuxPodman.check(ctx)).toMatchObject({
      state: "warn",
      version: "4.9.4",
      fix: { label: "Update" },
    })
    await linuxPodman.fix?.(ctx)
    expect(host.elevatedRuns).toEqual([
      "/bin/sh -c dnf upgrade -y podman crun fuse-overlayfs",
    ])
  })

  it("shows why Podman does not work", async () => {
    const broken = linuxHost({
      [INFO]: fail(
        'Error: default OCI runtime "crun" not found: invalid argument',
      ),
    })
    expect(await linuxPodman.check(fakeContext(broken))).toMatchObject({
      state: "warn",
      detail:
        'Podman is installed, but it does not work: Error: default OCI runtime "crun" not found: invalid argument',
    })
    const runc = linuxHost({ [INFO]: info("runc") })
    expect((await linuxPodman.check(fakeContext(runc))).detail).toContain(
      "runc instead of crun",
    )
  })

  it("gives a user without subordinate IDs the next free range", async () => {
    const host = linuxHost({
      [INFO]: info("crun", 1),
      [`${PODMAN} system migrate`]: ok(),
      podman: ok(),
    })
    host.files["/etc/subuid"] = "alice:100000:65536\nbob:165536:65536\n"
    host.files["/etc/subgid"] = "alice:100000:65536\n"
    const ctx = fakeContext(host)
    expect(await linuxPodman.check(ctx)).toMatchObject({
      state: "warn",
      detail: "Your user account is not set up for containers yet.",
      fix: { label: "Set up" },
    })
    await linuxPodman.fix?.(ctx)
    expect(host.elevatedRuns).toEqual([
      "/bin/sh -c printf '%s\\n' 'dev:231072:65536' >>/etc/subuid && printf '%s\\n' 'dev:231072:65536' >>/etc/subgid",
    ])
    expect(host.runs).toContain("podman system migrate")
  })

  it("turns on linger, with a password prompt only when needed", async () => {
    const host = linuxHost({
      [LINGER]: ok("no\n"),
      "loginctl enable-linger": ok(),
    })
    const ctx = fakeContext(host)
    expect(await linuxPodman.check(ctx)).toMatchObject({
      state: "warn",
      detail: "Your environments stop when you log out.",
      fix: { label: "Keep them running" },
    })
    await linuxPodman.fix?.(ctx)
    expect(host.runs).toContain("loginctl enable-linger")
    expect(host.elevatedRuns).toEqual([])

    host.commands["loginctl enable-linger"] = fail("Access denied")
    await linuxPodman.fix?.(ctx)
    expect(host.elevatedRuns).toEqual([
      "/bin/sh -c loginctl enable-linger 'dev'",
    ])
  })

  it("refuses unexpected user names instead of passing them to a shell", async () => {
    const host = linuxHost({}, { installed: [] })
    host.userName = "dev'; rm -rf /"
    await expect(linuxPodman.fix?.(fakeContext(host))).rejects.toThrow(
      /user name/,
    )
    expect(host.elevatedRuns).toEqual([])
  })

  it("picks a subordinate ID range after all ranges in use", () => {
    expect(nextSubidEntry("dev", "", "")).toBe("dev:100000:65536")
    expect(
      nextSubidEntry(
        "dev",
        "dockremap:100000000:100000001\n# comment\n",
        "x:100000:65536",
      ),
    ).toBe("dev:200000001:65536")
  })
})

describe("Podman settings (Linux)", () => {
  it("uses a store and runtime of Silicon Harbor's own", () => {
    const settings = linuxPodmanSettings({
      homeDir: "/home/dev",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      userName: "dev",
    })
    expect(settings.env).toEqual({
      CONTAINERS_STORAGE_CONF: "/home/dev/.silicon-harbor/podman/storage.conf",
      CONTAINERS_CONF_OVERRIDE:
        "/home/dev/.silicon-harbor/podman/containers.conf",
    })
    expect(settings.graphRoot).toBe(
      "/home/dev/.local/share/silicon-harbor/containers/storage",
    )
    const [storage, containers] = settings.files.map((f) => f.content)
    expect(storage).toContain(
      'runroot = "/run/user/1000/silicon-harbor/containers"',
    )
    expect(storage).toContain('mount_program = "/usr/bin/fuse-overlayfs"')
    expect(containers).toContain('runtime = "crun"')
  })

  it("falls back to /tmp without XDG_RUNTIME_DIR", () => {
    const settings = linuxPodmanSettings({
      homeDir: "/home/dev",
      env: { XDG_DATA_HOME: "/data", SH_DEVSY_HOME: "/sh" },
      userName: "dev",
    })
    expect(settings.files[0]?.path).toBe("/sh/podman/storage.conf")
    expect(settings.graphRoot).toBe("/data/silicon-harbor/containers/storage")
    expect(settings.files[0]?.content).toContain(
      'runroot = "/tmp/silicon-harbor-containers-dev"',
    )
  })
})

describe("container engine: Podman machine (Windows)", () => {
  const PODMAN = "C:\\Program Files\\Podman\\podman.exe"
  const CIM =
    "powershell.exe -NoProfile -NonInteractive -Command (Get-CimInstance -ClassName Win32_OptionalFeature -Filter \"Name='Microsoft-Hyper-V-All'\").InstallState"
  const GROUPS = "whoami.exe /groups /fo csv /nh"
  const LIST = `${PODMAN} machine list --format json`
  const INFO = `${PODMAN} info --format {{.Host.Security.Rootless}}`
  const machine = (running: boolean) =>
    ok(JSON.stringify([{ Name: "silicon-harbor", Running: running }]))
  const winHost = (
    commands: Record<string, ReturnType<typeof ok>> = {},
    installed = true,
  ) =>
    new FakeHost({
      platform: "win32",
      env: {
        ProgramFiles: "C:\\Program Files",
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      },
      files: installed ? { [PODMAN]: "" } : {},
      commands: {
        [`${PODMAN} --version`]: ok("podman version 6.2.1\n"),
        [CIM]: ok("1\r\n"),
        [GROUPS]: ok(
          '"BUILTIN\\Hyper-V Administrators","Alias","S-1-5-32-578"\r\n',
        ),
        [LIST]: machine(true),
        [INFO]: ok("true\n"),
        ...commands,
      },
    })

  it("is ok when the machine runs and answers", async () => {
    expect(await windowsPodman.check(fakeContext(winHost()))).toEqual({
      id: "container-engine",
      title: "Container engine",
      state: "ok",
      version: "6.2.1",
      detail: "Podman is ready.",
    })
  })

  it("installs Podman when missing", async () => {
    const host = winHost({}, false)
    const ctx = fakeContext(host, {
      onInstall: () => {
        host.files[PODMAN] = ""
      },
    })
    expect(await windowsPodman.check(ctx)).toMatchObject({
      state: "missing",
      fix: { label: "Install" },
    })
    await windowsPodman.fix?.(ctx)
    expect(ctx.installs.map((i) => i.id)).toEqual(["podman"])
  })

  it("offers an update for an old Podman", async () => {
    const host = winHost({
      [`${PODMAN} --version`]: ok("podman version 5.8.0"),
    })
    expect(await windowsPodman.check(fakeContext(host))).toMatchObject({
      state: "warn",
      fix: { label: "Update" },
    })
  })

  it("turns on Hyper-V and prepares Podman for it, then asks for a restart", async () => {
    const host = winHost({ [CIM]: ok("2\r\n") })
    const ctx = fakeContext(host)
    expect(await windowsPodman.check(ctx)).toMatchObject({
      state: "warn",
      fix: { label: "Turn on", needsReboot: true },
    })
    expect(await windowsPodman.fix?.(ctx)).toEqual({ needsReboot: true })
    expect(host.elevatedRuns).toHaveLength(1)
    expect(host.elevatedRuns[0]).toContain(
      "Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All",
    )
    expect(host.elevatedRuns[0]).toContain(
      "& 'C:\\Program Files\\Podman\\podman.exe' system hyperv-prep",
    )
    expect(
      await windowsPodman.check(fakeContext(host, { pending: "reboot" })),
    ).toMatchObject({
      detail: "Hyper-V is turned on. Restart the computer once to finish.",
    })
  })

  it("says when Windows has no Hyper-V", async () => {
    const status = await windowsPodman.check(
      fakeContext(winHost({ [CIM]: ok("") })),
    )
    expect(status).toMatchObject({ state: "missing" })
    expect(status.fix).toBeUndefined()
  })

  it("adds the user to the Hyper-V administrators", async () => {
    const host = winHost({
      [GROUPS]: ok('"BUILTIN\\Users","Alias","S-1-5-32-545"'),
    })
    const ctx = fakeContext(host)
    expect(await windowsPodman.check(ctx)).toMatchObject({
      fix: { label: "Set up", needsRelogin: true },
    })
    expect(await windowsPodman.fix?.(ctx)).toEqual({ needsRelogin: true })
    expect(host.elevatedRuns[0]).toContain("system hyperv-prep")
  })

  it("creates the machine with the computer's size and its CA certificates", async () => {
    const host = winHost({ [LIST]: ok("[]") })
    host.cpus = 12
    host.memoryBytes = 32 * 1024 ** 3
    host.commands[PODMAN] = ok()
    const ctx = fakeContext(host)
    expect(await windowsPodman.check(ctx)).toMatchObject({
      fix: { label: "Create" },
    })
    await windowsPodman.fix?.(ctx)
    expect(host.runs).toContain(
      `${PODMAN} machine init silicon-harbor --cpus 6 --memory 16384 --disk-size 200 --import-native-ca --now`,
    )
  })

  it("starts a stopped machine by itself", async () => {
    const host = winHost({ [LIST]: machine(false) })
    host.commands[PODMAN] = ok()
    const ctx = fakeContext(host)
    expect(await windowsPodman.check(ctx)).toMatchObject({
      fix: { label: "Start", automatic: true },
    })
    await windowsPodman.fix?.(ctx)
    expect(host.runs).toContain(`${PODMAN} machine start silicon-harbor`)
  })

  it("restarts a machine that does not answer", async () => {
    const host = winHost({ [INFO]: fail("Cannot connect to Podman") })
    host.commands[PODMAN] = ok()
    const ctx = fakeContext(host)
    expect(await windowsPodman.check(ctx)).toMatchObject({
      detail:
        "The virtual machine is running, but it does not respond: Cannot connect to Podman",
      fix: { label: "Restart" },
    })
    host.runs = []
    await windowsPodman.fix?.(ctx)
    expect(host.runs.filter((r) => r.includes(" machine "))).toEqual([
      `${PODMAN} machine list --format json`,
      `${PODMAN} machine stop silicon-harbor`,
      `${PODMAN} machine start silicon-harbor`,
    ])
  })
})

describe("Podman machine settings", () => {
  it("connects every podman call to the machine, with Hyper-V on Windows", () => {
    const settings = machineSettings({
      platform: "win32",
      arch: "x64",
      homeDir: "C:\\Users\\dev",
      env: {},
    })
    expect(settings.env).toEqual({
      CONTAINERS_CONF_OVERRIDE:
        "C:\\Users\\dev\\.silicon-harbor\\podman\\containers.conf",
      CONTAINER_CONNECTION: "silicon-harbor",
    })
    expect(settings.files[0]?.content).toContain('provider = "hyperv"')
  })

  it("uses applehv with Rosetta on Apple Silicon", () => {
    const content = machineSettings({
      platform: "darwin",
      arch: "arm64",
      homeDir: "/Users/dev",
      env: {},
    }).files[0]?.content
    expect(content).toContain('provider = "applehv"')
    expect(content).toContain("rosetta = true")
  })

  it("sizes the machine from the computer", () => {
    expect(machineResources(4, 8 * 1024 ** 3)).toEqual({
      cpus: 2,
      memoryMiB: 4096,
      diskGiB: 200,
    })
    expect(machineResources(16, 24 * 1024 ** 3)).toEqual({
      cpus: 8,
      memoryMiB: 12288,
      diskGiB: 200,
    })
    expect(machineResources(32, 128 * 1024 ** 3).memoryMiB).toBe(16384)
  })
})

describe("WSL", () => {
  it("parses wsl --version", () => {
    expect(parseWslVersion("WSL version: 2.6.1.0\r\nKernel version: 6.6")).toBe(
      "2.6.1.0",
    )
    expect(parseWslVersion("WSL-Version: 2.3.26.0")).toBe("2.3.26.0")
  })

  it("is ok with WSL 2", async () => {
    const host = new FakeHost({
      platform: "win32",
      commands: { "wsl.exe --version": ok("WSL version: 2.6.1.0\r\n") },
    })
    expect(await wsl.check(fakeContext(host))).toEqual({
      id: "wsl",
      title: "WSL 2",
      state: "ok",
      version: "2.6.1",
      detail: "WSLg shows graphical tools from your environments.",
    })
  })

  it("installs WSL elevated and asks for a restart", async () => {
    const host = new FakeHost({
      platform: "win32",
      commands: { "wsl.exe": fail("not installed", 50) },
    })
    const ctx = fakeContext(host)
    expect(await wsl.check(ctx)).toMatchObject({
      state: "missing",
      fix: { label: "Install", needsReboot: true },
    })
    expect(await wsl.fix?.(ctx)).toEqual({ needsReboot: true })
    expect(host.elevatedRuns).toEqual(["wsl.exe --install --no-distribution"])

    const pending = fakeContext(host, { pending: "reboot" })
    expect(await wsl.check(pending)).toMatchObject({
      state: "warn",
      detail: "Installed. Restart the computer once to finish.",
    })
  })

  it("updates the old in-box WSL", async () => {
    const host = new FakeHost({
      platform: "win32",
      commands: {
        "wsl.exe --version": fail("invalid option"),
        "wsl.exe --status": ok("Default Version: 1"),
      },
    })
    const ctx = fakeContext(host)
    expect(await wsl.check(ctx)).toMatchObject({
      state: "warn",
      fix: { label: "Update" },
    })
    await wsl.fix?.(ctx)
    expect(host.elevatedRuns).toEqual(["wsl.exe --update"])
  })
})

describe("XQuartz", () => {
  it("installs the pkg and asks to log in again", async () => {
    const host = new FakeHost({ platform: "darwin" })
    const ctx = fakeContext(host)
    expect(await xquartz.check(ctx)).toMatchObject({
      state: "missing",
      detail:
        "Not installed. Graphical tools in your environments will not open.",
      fix: { label: "Install", needsRelogin: true },
    })
    expect(await xquartz.fix?.(ctx)).toEqual({ needsRelogin: true })
    expect(ctx.installs).toEqual([{ id: "xquartz", binaryDest: undefined }])
  })

  it("is done but notes the pending re-login until DISPLAY is set", async () => {
    const host = new FakeHost({
      platform: "darwin",
      dirs: ["/Applications/Utilities/XQuartz.app"],
      commands: { "/usr/bin/defaults": ok("2.8.6") },
    })
    const waiting = fakeContext(host, { pending: "relogin" })
    expect(await xquartz.check(waiting)).toMatchObject({
      state: "ok",
      detail: "Installed. Log out and back in once to finish.",
    })
    expect(waiting.resolved).toBe(false)

    host.env.DISPLAY = "/private/tmp/com.apple.launchd.x/org.xquartz:0"
    const after = fakeContext(host, { pending: "relogin" })
    expect(await xquartz.check(after)).toEqual({
      id: "xquartz",
      title: "XQuartz",
      state: "ok",
      version: "2.8.6",
      detail: "Shows graphical tools from your environments.",
    })
    expect(after.resolved).toBe(true)
  })
})

describe("docker config", () => {
  it("respects DOCKER_CONFIG", () => {
    expect(dockerConfigPath({}, "/home/dev")).toBe(
      "/home/dev/.docker/config.json",
    )
    expect(dockerConfigPath({ DOCKER_CONFIG: "/etc/dc" }, "/home/dev")).toBe(
      "/etc/dc/config.json",
    )
  })

  it("adds the icr helper and keeps every other key", () => {
    const read = parseDockerConfig(
      JSON.stringify({
        credsStore: "osxkeychain",
        auths: { "ghcr.io": {} },
        credHelpers: { "gcr.io": "gcloud" },
        proxies: { default: { httpProxy: "http://p" } },
      }),
    )
    if (!read.ok) throw new Error("parse failed")
    const merged = JSON.parse(mergeIcrHelper(read.config))
    expect(merged).toEqual({
      credsStore: "osxkeychain",
      auths: { "ghcr.io": {} },
      credHelpers: { "gcr.io": "gcloud", "icr.io": "icr" },
      proxies: { default: { httpProxy: "http://p" } },
    })
    expect(hasIcrHelper(merged)).toBe(true)
  })

  it("creates a config when there is none and rejects broken JSON", () => {
    const empty = parseDockerConfig(null)
    if (!empty.ok) throw new Error("parse failed")
    expect(JSON.parse(mergeIcrHelper(empty.config))).toEqual({
      credHelpers: { "icr.io": "icr" },
    })
    expect(parseDockerConfig("{ nope").ok).toBe(false)
    expect(parseDockerConfig("[1]").ok).toBe(false)
  })
})

describe("versionAtLeast", () => {
  it("compares dotted versions numerically", () => {
    expect(versionAtLeast("0.2.0", "0.2.0")).toBe(true)
    expect(versionAtLeast("0.10.0", "0.9.1")).toBe(true)
    expect(versionAtLeast("1.0", "0.2.0")).toBe(true)
    expect(versionAtLeast("0.1.0", "0.2.0")).toBe(false)
    expect(versionAtLeast("0.2", "0.2.1")).toBe(false)
  })
})

describe("credential helper", () => {
  const config = "/home/dev/.docker/config.json"
  const binDir = "/home/dev/.silicon-harbor/bin"
  const installable = ManifestSchema.parse({
    ...loadManifest(),
    items: {
      ...loadManifest().items,
      "docker-credential-icr": {
        name: "docker-credential-icr",
        version: "0.1.0",
        homepage: "https://github.com/imphil/docker-credential-icr",
        assets: {
          "linux-x64": {
            kind: "binary",
            url: "https://example.com/docker-credential-icr",
            sha256: "b".repeat(64),
          },
        },
      },
    },
  })

  it("offers the install for the pinned release", async () => {
    const host = new FakeHost({ platform: "linux" })
    const status = await credentialHelper.check(fakeContext(host))
    expect(status).toMatchObject({
      state: "missing",
      fix: { label: "Install" },
    })
  })

  it("explains that it cannot be installed while no release exists", async () => {
    const host = new FakeHost({ platform: "linux" })
    const unreleased = ManifestSchema.parse({
      ...loadManifest(),
      items: {
        ...loadManifest().items,
        "docker-credential-icr": {
          ...loadManifest().items["docker-credential-icr"],
          version: null,
          assets: {},
        },
      },
    })
    const status = await credentialHelper.check(
      fakeContext(host, { manifest: unreleased }),
    )
    expect(status.state).toBe("missing")
    expect(status.fix).toBeUndefined()
    expect(status.detail).toMatch(/cannot be installed automatically yet/)
  })

  it("on macOS stages the download and copies it to /usr/local/bin with the admin prompt", async () => {
    const host = new FakeHost({
      platform: "darwin",
      files: { [config]: "{}\n" },
    })
    const macInstallable = ManifestSchema.parse({
      ...installable,
      items: {
        ...installable.items,
        "docker-credential-icr": {
          ...installable.items["docker-credential-icr"],
          assets: {
            "darwin-arm64": {
              kind: "binary",
              url: "https://example.com/docker-credential-icr",
              sha256: "b".repeat(64),
            },
          },
        },
      },
    })
    const ctx = fakeContext(host, {
      manifest: macInstallable,
      binDir: userBinDir("darwin", "/Users/dev", {}),
    })
    await credentialHelper.fix?.(ctx)
    expect(ctx.installs).toHaveLength(1)
    const staged = ctx.installs[0].binaryDest ?? ""
    expect(staged).not.toContain("/usr/local/bin")
    expect(host.elevatedRuns).toEqual([
      `/bin/sh -c mkdir -p '/usr/local/bin' && install -m 0755 '${staged}' '/usr/local/bin/docker-credential-icr'`,
    ])
  })

  it("on Windows installs per user and adds the folder to the user's PATH", async () => {
    const host = new FakeHost({
      platform: "win32",
      files: { "C:\\Users\\dev\\.docker\\config.json": "{}\n" },
      commands: { "powershell.exe": ok("") },
    })
    const binDir = userBinDir("win32", "C:\\Users\\dev", {
      LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
    })
    expect(binDir).toBe(
      "C:\\Users\\dev\\AppData\\Local\\Programs\\docker-credential-icr",
    )
    const winInstallable = ManifestSchema.parse({
      ...installable,
      items: {
        ...installable.items,
        "docker-credential-icr": {
          ...installable.items["docker-credential-icr"],
          assets: {
            "win32-x64": {
              kind: "binary",
              url: "https://example.com/docker-credential-icr.exe",
              sha256: "b".repeat(64),
            },
          },
        },
      },
    })
    const ctx = fakeContext(host, { manifest: winInstallable, binDir })
    await credentialHelper.fix?.(ctx)
    expect(ctx.installs).toEqual([
      {
        id: "docker-credential-icr",
        binaryDest: `${binDir}\\docker-credential-icr.exe`,
      },
    ])
    expect(host.elevatedRuns).toEqual([])
    const ps = host.runs.find((r) => r.startsWith("powershell.exe"))
    expect(ps).toContain(`$d = '${binDir}'`)
    expect(ps).toContain("SetEnvironmentVariable('Path', $n, 'User')")
  })

  it("on Linux installs into ~/.local/bin", () => {
    expect(userBinDir("linux", "/home/dev", {})).toBe("/home/dev/.local/bin")
  })

  it("installs into our bin dir and merges the config with a backup", async () => {
    const original = '{\n\t"credsStore": "secretservice"\n}\n'
    const host = new FakeHost({
      platform: "linux",
      files: { [config]: original, "/tmp/dl": "bin" },
    })
    const ctx = fakeContext(host, { manifest: installable, binDir })
    expect(await credentialHelper.check(ctx)).toMatchObject({
      state: "missing",
      fix: { label: "Install" },
    })
    await credentialHelper.fix?.(ctx)
    expect(ctx.installs).toEqual([
      {
        id: "docker-credential-icr",
        binaryDest: `${binDir}/docker-credential-icr`,
      },
    ])
    expect(host.writes.map((w) => w.path)).toEqual([
      `${config}.silicon-harbor-backup`,
      config,
    ])
    expect(host.writes[0].content).toBe(original)
    expect(JSON.parse(host.files[config])).toEqual({
      credsStore: "secretservice",
      credHelpers: { "icr.io": "icr" },
    })
  })

  it("sets up the config when only that is missing, and is ok afterwards", async () => {
    const host = new FakeHost({
      platform: "linux",
      path: { "docker-credential-icr": "/usr/local/bin/docker-credential-icr" },
      commands: {
        "/usr/local/bin/docker-credential-icr --version": ok(
          "docker-credential-icr 0.2.0\n",
        ),
      },
    })
    const ctx = fakeContext(host)
    expect(await credentialHelper.check(ctx)).toMatchObject({
      state: "warn",
      detail: "Installed, but not set up for icr.io yet.",
      fix: { label: "Set up" },
    })
    await credentialHelper.fix?.(ctx)
    expect(ctx.installs).toEqual([])
    expect(host.writes.map((w) => w.path)).toEqual([config])
    expect(await credentialHelper.check(ctx)).toMatchObject({
      state: "ok",
      version: "0.2.0",
      detail: "Signs in to icr.io with your IBM Cloud login.",
    })
  })

  it("pins a release new enough for Silicon Harbor", () => {
    const pinned = loadManifest().items["docker-credential-icr"]?.version
    expect(pinned && versionAtLeast(pinned, ICR_MIN_VERSION)).toBe(true)
  })

  it("updates a helper too old for Silicon Harbor (no `check`)", async () => {
    const helper = `${binDir}/docker-credential-icr`
    const host = new FakeHost({
      platform: "linux",
      path: { "docker-credential-icr": helper },
      files: { [config]: '{"credHelpers":{"icr.io":"icr"}}\n' },
      commands: {
        [`${helper} --version`]: ok("docker-credential-icr 0.1.0\n"),
      },
    })
    const ctx = fakeContext(host, { manifest: installable })
    expect(await credentialHelper.check(ctx)).toMatchObject({
      state: "warn",
      version: "0.1.0",
      detail: "Version 0.1.0 is too old: Silicon Harbor needs 0.2.0 or later.",
      fix: { label: "Update" },
    })
    await credentialHelper.fix?.(ctx)
    expect(ctx.installs).toEqual([
      { id: "docker-credential-icr", binaryDest: helper },
    ])
  })

  it("never overwrites an unreadable config", async () => {
    const host = new FakeHost({
      platform: "linux",
      path: { "docker-credential-icr": "/usr/bin/docker-credential-icr" },
      files: { [config]: "{ broken" },
    })
    const ctx = fakeContext(host)
    const status = await credentialHelper.check(ctx)
    expect(status.state).toBe("warn")
    expect(status.fix).toBeUndefined()
    await expect(credentialHelper.fix?.(ctx)).rejects.toThrow(/left unchanged/)
    expect(host.writes).toEqual([])
  })
})

describe("IDE", () => {
  it("lists the found IDEs with the default first", async () => {
    const host = new FakeHost({
      platform: "linux",
      path: { codium: "/usr/bin/codium", code: "/usr/bin/code" },
      commands: {
        "/usr/bin/code --version": ok("1.106.0\nabc\nx64\n"),
        "/usr/bin/codium --version": ok("1.105.1\n"),
      },
    })
    expect(
      await ide.check(
        fakeContext(host, { settings: { defaultIde: "codium" } }),
      ),
    ).toEqual({
      id: "ide",
      title: "IDE",
      state: "ok",
      detail: "VSCodium is ready. Also installed: Visual Studio Code.",
      ides: [
        {
          id: "bob",
          label: "IBM Bob",
          installed: false,
          downloadUrl: "https://bob.ibm.com/download?bob=ide",
          recommended: true,
        },
        {
          id: "vscode",
          label: "Visual Studio Code",
          installed: true,
          version: "1.106.0",
          downloadUrl: "https://code.visualstudio.com/download",
        },
        {
          id: "codium",
          label: "VSCodium",
          installed: true,
          version: "1.105.1",
          downloadUrl: "https://vscodium.com/#install",
        },
      ],
    })
  })

  it("finds IBM Bob and VSCodium by their macOS app paths", async () => {
    const bob = "/Applications/Bobide.app/Contents/Resources/app/bin/bobide"
    const codium =
      "/Applications/VSCodium.app/Contents/Resources/app/bin/codium"
    const host = new FakeHost({
      platform: "darwin",
      files: { [bob]: "", [codium]: "" },
      commands: { [`${bob} --version`]: ok("1.126.0+bob2.2.1\nabc\nx64\n") },
    })
    const status = await ide.check(
      fakeContext(host, { settings: { defaultIde: "bob" } }),
    )
    expect(status).toMatchObject({
      state: "ok",
      detail: "IBM Bob is ready. Also installed: VSCodium.",
    })
    expect(status.version).toBeUndefined()
    // Bob's version, not the VS Code version it is built on.
    expect(status.ides?.find((i) => i.id === "bob")?.version).toBe("2.2.1")
  })

  it("makes the only installed IDE the default, without a warning", async () => {
    const host = new FakeHost({
      platform: "linux",
      path: { code: "/usr/bin/code" },
      commands: { "/usr/bin/code --version": ok("1.106.0\n") },
    })
    const ctx = fakeContext(host, { settings: { defaultIde: "bob" } })
    expect(await ide.check(ctx)).toMatchObject({
      state: "ok",
      detail: "Visual Studio Code is ready.",
    })
    expect(ctx.settings().defaultIde).toBe("vscode")
  })

  it("leaves the default alone when it is the only IDE", async () => {
    const host = new FakeHost({
      platform: "linux",
      path: { bobide: "/opt/bob/bobide" },
    })
    const ctx = fakeContext(host)
    expect(await ide.check(ctx)).toMatchObject({
      state: "ok",
      detail: "IBM Bob is ready.",
    })
    expect(ctx.settings().defaultIde).toBe("bob")
  })

  it("warns when the default IDE is missing but several others exist", async () => {
    const host = new FakeHost({
      platform: "linux",
      path: { code: "/usr/bin/code", codium: "/usr/bin/codium" },
    })
    const ctx = fakeContext(host)
    expect(await ide.check(ctx)).toMatchObject({
      state: "warn",
      detail:
        "IBM Bob was not found. Found: Visual Studio Code, VSCodium. Change the default IDE in Settings › IDE.",
    })
    expect(ctx.settings().defaultIde).toBe("bob")
  })

  it("opens the IBM Bob download page when no IDE is installed", async () => {
    const host = new FakeHost({ platform: "win32" })
    const ctx = fakeContext(host)
    expect(await ide.check(ctx)).toMatchObject({
      state: "missing",
      fix: { label: "Get IBM Bob" },
    })
    await ide.fix?.(ctx)
    expect(host.opened).toEqual([BOB_DOWNLOAD_URL])
    expect(BOB_DOWNLOAD_URL).toBe("https://bob.ibm.com/download?bob=ide")
  })
})

describe("GitHub CLI sign-in", () => {
  const SIGNED_IN =
    "github.ibm.com:\n    git_protocol: https\n    users:\n        dev:\n    user: dev\n"
  const FEDORA = "NAME=Fedora Linux\nID=fedora\nVERSION_ID=43\n"
  const GH_VERSION = ok(
    "gh version 2.105.0 (2026-11-10)\nhttps://github.com/cli/cli/releases/tag/v2.105.0\n",
  )
  const PURPOSE = "Signs Git and the GitHub CLI in to github.ibm.com."

  describe("Linux", () => {
    const HOSTS = "/home/dev/.config/gh/hosts.yml"
    const GH = "/usr/bin/gh"

    function linuxHost(
      opts: {
        tools?: boolean
        signedIn?: boolean
        helper?: boolean
        rewrite?: string
        fedora?: boolean
        env?: NodeJS.ProcessEnv
      } = {},
    ) {
      const { tools = true, signedIn = true, helper = true } = opts
      const state = { helper }
      const host = new FakeHost({
        platform: "linux",
        env: opts.env,
        path: tools ? { gh: GH, git: "/usr/bin/git" } : {},
        files: {
          ...(signedIn ? { [HOSTS]: SIGNED_IN } : {}),
          ...(opts.fedora === false ? {} : { "/etc/os-release": FEDORA }),
        },
        commands: {
          [`${GH} --version`]: GH_VERSION,
          "git config --get-all credential.https://github.ibm.com.helper":
            () =>
              state.helper
                ? ok("\n!/usr/bin/gh auth git-credential\n")
                : fail(""),
          "git config --get-all credential.helper": fail(""),
          "git config --get-regexp ^url\\..*\\.insteadof$": opts.rewrite
            ? ok(`${opts.rewrite}\n`)
            : fail(""),
          [`${GH} auth setup-git --hostname github.ibm.com`]: () => {
            state.helper = true
            return ok("")
          },
        },
      })
      return { host, state }
    }

    it("is ok when gh is signed in and Git uses it", async () => {
      const { host } = linuxHost()
      expect(await gitCredentials.check(fakeContext(host))).toEqual({
        id: "git-credentials",
        title: "GitHub CLI",
        state: "ok",
        version: "2.105.0",
        detail: PURPOSE,
      })
    })

    it("installs gh with dnf, then signs in through the browser", async () => {
      const { host } = linuxHost({ tools: false, signedIn: false })
      const ctx = fakeContext(host, {
        onSignIn: (onCode) => {
          onCode({
            code: "ABCD-1234",
            url: "https://github.ibm.com/login/device",
          })
          host.files[HOSTS] = SIGNED_IN
        },
      })
      expect(await gitCredentials.check(ctx)).toMatchObject({
        state: "missing",
        detail: `Not installed (gh, git). ${PURPOSE}`,
        fix: { label: "Install" },
      })
      host.elevatedResponses["/bin/sh"] = () => {
        host.path.gh = GH
        host.path.git = "/usr/bin/git"
        return ok("")
      }
      await gitCredentials.fix?.(ctx)
      expect(host.elevatedRuns).toEqual(["/bin/sh -c dnf install -y gh git"])
      expect(ctx.signIns).toBe(1)
      expect(ctx.progressLog.at(-1)).toBe(
        "Enter the code ABCD-1234 on the page that opened in your browser (it is on your clipboard).",
      )
      expect((await gitCredentials.check(ctx)).state).toBe("ok")
    })

    it("asks for a sign-in", async () => {
      const { host } = linuxHost({ signedIn: false })
      const ctx = fakeContext(host)
      expect(await gitCredentials.check(ctx)).toMatchObject({
        state: "warn",
        version: "2.105.0",
        detail: "Not signed in to github.ibm.com yet.",
        fix: { label: "Sign in" },
      })
      await gitCredentials.fix?.(ctx)
      expect(ctx.signIns).toBe(1)
      expect((await gitCredentials.check(ctx)).state).toBe("warn")
    })

    it("sets Git up to use gh when only that is missing", async () => {
      const { host } = linuxHost({ helper: false })
      const ctx = fakeContext(host)
      expect(await gitCredentials.check(ctx)).toMatchObject({
        state: "warn",
        fix: { label: "Set up" },
      })
      await gitCredentials.fix?.(ctx)
      expect(host.runs).toContain(
        `${GH} auth setup-git --hostname github.ibm.com`,
      )
      expect(ctx.signIns).toBe(0)
      expect((await gitCredentials.check(ctx)).state).toBe("ok")
    })

    it("warns about an insteadOf rule that rewrites HTTPS, without a fix", async () => {
      const { host } = linuxHost({
        rewrite: "url.git@github.ibm.com:.insteadof https://github.ibm.com/",
      })
      const status = await gitCredentials.check(fakeContext(host))
      expect(status).toMatchObject({ state: "warn" })
      expect(status.detail).toContain(
        "(url.git@github.ibm.com:.insteadof = https://github.ibm.com/)",
      )
      expect(status.fix).toBeUndefined()
    })

    it("only offers the install on Fedora", async () => {
      const { host } = linuxHost({ tools: false, fedora: false })
      const status = await gitCredentials.check(fakeContext(host))
      expect(status).toMatchObject({ state: "missing" })
      expect(status.fix).toBeUndefined()
    })

    it("honours GH_CONFIG_DIR", async () => {
      const { host } = linuxHost({
        signedIn: false,
        env: { GH_CONFIG_DIR: "/cfg/gh" },
      })
      host.files["/cfg/gh/hosts.yml"] = SIGNED_IN
      expect((await gitCredentials.check(fakeContext(host))).state).toBe("ok")
    })
  })

  describe("macOS", () => {
    it("asks Apple's installer for Git when the developer tools are missing", async () => {
      const host = new FakeHost({
        platform: "darwin",
        commands: { "/usr/bin/xcode-select -p": fail("not installed", 2) },
      })
      const ctx = fakeContext(host)
      expect(await gitCredentials.check(ctx)).toMatchObject({
        state: "missing",
        fix: { label: "Install Git" },
      })
      await gitCredentials.fix?.(ctx)
      expect(host.runs).toContain("/usr/bin/xcode-select --install")
      expect(ctx.installs).toEqual([])
      expect(ctx.signIns).toBe(0)
    })

    it("installs the pinned gh package, then signs in", async () => {
      const host = new FakeHost({
        platform: "darwin",
        commands: {
          "/usr/bin/xcode-select -p": ok("/Library/Developer/CommandLineTools"),
          "/usr/local/bin/gh --version": GH_VERSION,
        },
      })
      const ctx = fakeContext(host, {
        // The pkg puts gh into /usr/local/bin, not on the app's PATH yet.
        onInstall: () => {
          host.files["/usr/local/bin/gh"] = ""
        },
      })
      expect(await gitCredentials.check(ctx)).toMatchObject({
        title: "GitHub CLI",
        state: "missing",
        detail: `Not installed. ${PURPOSE}`,
        fix: { label: "Install" },
      })
      await gitCredentials.fix?.(ctx)
      expect(ctx.installs.map((i) => i.id)).toEqual(["gh"])
      expect(ctx.signIns).toBe(1)
    })
  })

  describe("Windows", () => {
    const GH = "C:\\Program Files\\GitHub CLI\\gh.exe"
    const HOSTS = "C:\\Users\\dev\\AppData\\Roaming\\GitHub CLI\\hosts.yml"
    const env = {
      ProgramFiles: "C:\\Program Files",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
    }

    it("installs Git for Windows when Git is missing", async () => {
      const host = new FakeHost({ platform: "win32", env })
      const ctx = fakeContext(host)
      expect(await gitCredentials.check(ctx)).toMatchObject({
        state: "missing",
        detail: "Git is not installed. Git for Windows adds it.",
        fix: { label: "Install Git" },
      })
      await gitCredentials.fix?.(ctx)
      expect(ctx.installs.map((i) => i.id)).toContain("git-for-windows")
    })

    it("finds a freshly installed gh in Program Files and its sign-in in AppData", async () => {
      const host = new FakeHost({
        platform: "win32",
        env,
        files: { [GH]: "", [HOSTS]: SIGNED_IN },
        commands: {
          "git --version": ok("git version 2.56.1.windows.1\n"),
          [`${GH} --version`]: GH_VERSION,
          "git config --get-all credential.https://github.ibm.com.helper": ok(
            "\n!'C:\\Program Files\\GitHub CLI\\gh.exe' auth git-credential\n",
          ),
          "git config --get-regexp ^url\\..*\\.insteadof$": fail(""),
        },
      })
      expect(await gitCredentials.check(fakeContext(host))).toMatchObject({
        state: "ok",
        version: "2.105.0",
      })
    })

    it("installs the pinned gh MSI when gh is missing", async () => {
      const host = new FakeHost({
        platform: "win32",
        env,
        commands: { "git --version": ok("git version 2.56.1.windows.1\n") },
      })
      const ctx = fakeContext(host, {
        onInstall: () => {
          host.files[GH] = ""
        },
      })
      await gitCredentials.fix?.(ctx)
      expect(ctx.installs.map((i) => i.id)).toEqual(["gh"])
      expect(ctx.signIns).toBe(1)
    })
  })
})
