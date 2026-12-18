import { posix, win32 } from "node:path"
import type { RequirementStatus } from "../../shared/api"
import {
  MACHINE_NAME,
  machinePodmanMinVersion,
  machineResources,
  machineSettings,
} from "../engine/machine"
import { psQuote } from "./elevate"
import type { Host } from "./host"
import {
  firstVersion,
  type Requirement,
  type RequirementContext,
  versionAtLeast,
} from "./types"

/**
 * Container engine on Windows and macOS: rootless Podman in a machine of
 * Silicon Harbor's own (engine/machine.ts,
 * docs/developer/container-engine-decision.md), with Hyper-V on Windows and
 * Apple's virtualization (applehv) on macOS.
 *
 * One requirement, checked in order: Podman installed and recent enough;
 * on Windows Hyper-V on and the user allowed to run Hyper-V machines; on
 * Apple Silicon Rosetta installed (x86 containers); the machine created,
 * running and answering. Each fix takes the next step.
 */

/** Well-known SID of the local "Hyper-V Administrators" group. */
const HYPERV_ADMINS_SID = "S-1-5-32-578"
const MACHINE_START_MS = 10 * 60_000
/** Creating the machine downloads its disk image (about 1 GB). */
const MACHINE_INIT_MS = 30 * 60_000

type MachineState =
  | { kind: "missing" }
  | { kind: "old"; podman: string; version: string }
  | { kind: "no-hyperv"; podman: string; version: string }
  | { kind: "hyperv-off"; podman: string; version: string }
  | { kind: "not-prepared"; podman: string; version: string }
  | { kind: "no-rosetta"; podman: string; version: string }
  | { kind: "no-machine"; podman: string; version: string }
  | { kind: "stopped"; podman: string; version: string }
  | { kind: "not-responding"; podman: string; version: string; error: string }
  | { kind: "ok"; version: string }

/**
 * Where Podman's installers put podman: on Windows per machine (ours), the
 * legacy per-machine folder, per user; on macOS /opt/podman/bin. Empty on
 * Linux, where it is on PATH.
 */
export function podmanDirs(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === "darwin") return ["/opt/podman/bin"]
  if (platform !== "win32") return []
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES
  return [
    programFiles && win32.join(programFiles, "Podman"),
    programFiles && win32.join(programFiles, "RedHat", "Podman"),
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs", "Podman"),
  ].filter((p): p is string => Boolean(p))
}

function podmanCandidates(host: Host): string[] {
  return podmanDirs(host.platform, host.env).map((dir) =>
    host.platform === "win32"
      ? win32.join(dir, "podman.exe")
      : posix.join(dir, "podman"),
  )
}

/** Rosetta answers when an x86 program can run on this Mac. */
async function rosettaInstalled(host: Host): Promise<boolean> {
  const res = await host.run("/usr/bin/arch", ["-x86_64", "/usr/bin/true"])
  return res.code === 0
}

export async function findPodman(host: Host): Promise<string | null> {
  for (const candidate of podmanCandidates(host))
    if (await host.exists(candidate)) return candidate
  return host.which("podman")
}

function lastLine(text: string): string {
  return text.trim().split(/\r?\n/).slice(-1)[0] ?? ""
}

/** Hyper-V's optional feature: "on", "off", or "none" (e.g. Windows Home). */
async function hyperVState(host: Host): Promise<"on" | "off" | "none"> {
  const res = await host.run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `(Get-CimInstance -ClassName Win32_OptionalFeature -Filter "Name='Microsoft-Hyper-V-All'").InstallState`,
  ])
  const state = res.stdout.trim()
  if (state === "1") return "on"
  return state === "" ? "none" : "off"
}

async function inHyperVAdmins(host: Host): Promise<boolean> {
  const res = await host.run("whoami.exe", ["/groups", "/fo", "csv", "/nh"])
  return res.stdout.includes(HYPERV_ADMINS_SID)
}

/** The parts of `podman machine list --format json` we read. */
interface MachineListEntry {
  Name?: string
  Running?: boolean
  Starting?: boolean
}

export async function diagnoseMachine(host: Host): Promise<MachineState> {
  const podman = await findPodman(host)
  if (!podman) return { kind: "missing" }
  const version = firstVersion((await host.run(podman, ["--version"])).stdout)
  const minimum = machinePodmanMinVersion(host.platform, host.arch)
  if (!version || !versionAtLeast(version, minimum))
    return { kind: "old", podman, version: version ?? "" }
  const base = { podman, version }

  if (host.platform === "win32") {
    const hyperV = await hyperVState(host)
    if (hyperV === "none") return { kind: "no-hyperv", ...base }
    if (hyperV === "off") return { kind: "hyperv-off", ...base }
    if (!(await inHyperVAdmins(host))) return { kind: "not-prepared", ...base }
  }
  if (
    host.platform === "darwin" &&
    host.arch === "arm64" &&
    !(await rosettaInstalled(host))
  )
    return { kind: "no-rosetta", ...base }

  const { env } = machineSettings(host)
  const list = await host.run(podman, ["machine", "list", "--format", "json"], {
    env,
    timeoutMs: 30_000,
  })
  let machines: MachineListEntry[] = []
  try {
    machines =
      list.code === 0 ? (JSON.parse(list.stdout) as MachineListEntry[]) : []
  } catch {
    machines = []
  }
  const machine = machines.find(
    (m) => m.Name?.replace(/\*$/, "") === MACHINE_NAME,
  )
  if (!machine) return { kind: "no-machine", ...base }
  if (!machine.Running) return { kind: "stopped", ...base }

  const info = await host.run(
    podman,
    ["info", "--format", "{{.Host.Security.Rootless}}"],
    {
      env,
      timeoutMs: 30_000,
    },
  )
  if (info.code !== 0)
    return {
      kind: "not-responding",
      ...base,
      error: lastLine(info.stderr || info.stdout),
    }
  return { kind: "ok", version }
}

const TITLE = "Container engine"

export const podmanMachine: Requirement = {
  id: "container-engine",

  async check(ctx): Promise<RequirementStatus> {
    const state = await diagnoseMachine(ctx.host)
    const base = { id: "container-engine" as const, title: TITLE }
    const version = state.kind === "missing" ? undefined : state.version
    if (state.kind === "ok") ctx.resolvePending()
    switch (state.kind) {
      case "ok":
        return { ...base, state: "ok", version, detail: "Podman is ready." }
      case "missing":
        return {
          ...base,
          state: "missing",
          detail: "Podman is not installed. It runs your environments.",
          fix: { label: "Install" },
        }
      case "old":
        return {
          ...base,
          state: "warn",
          version,
          detail: `Podman ${state.version} is too old; Silicon Harbor needs ${machinePodmanMinVersion(ctx.host.platform, ctx.host.arch)} or later.`,
          fix: { label: "Update" },
        }
      case "no-hyperv":
        return {
          ...base,
          state: "missing",
          version,
          detail:
            "This edition of Windows has no Hyper-V, which runs your environments. Contact the Silicon Harbor team.",
        }
      case "hyperv-off":
        return ctx.pending === "reboot"
          ? {
              ...base,
              state: "warn",
              version,
              detail:
                "Hyper-V is turned on. Restart the computer once to finish.",
            }
          : {
              ...base,
              state: "warn",
              version,
              detail: "Hyper-V is turned off. It runs your environments.",
              fix: { label: "Turn on", needsReboot: true },
            }
      case "not-prepared":
        return ctx.pending
          ? {
              ...base,
              state: "warn",
              version,
              detail: "Set up. Log out and back in once to finish.",
            }
          : {
              ...base,
              state: "warn",
              version,
              detail: "Your user account is not set up for Hyper-V yet.",
              fix: { label: "Set up", needsRelogin: true },
            }
      case "no-rosetta":
        return {
          ...base,
          state: "warn",
          version,
          detail:
            "Rosetta is not installed. Your environments need it for x86 programs.",
          fix: { label: "Install" },
        }
      case "no-machine":
        return {
          ...base,
          state: "warn",
          version,
          detail:
            "The virtual machine for your environments does not exist yet.",
          fix: { label: "Create" },
        }
      case "stopped":
        return {
          ...base,
          state: "warn",
          version,
          detail: "The virtual machine for your environments is not running.",
          fix: { label: "Start", automatic: true },
        }
      case "not-responding":
        return {
          ...base,
          state: "warn",
          version,
          detail: `The virtual machine is running, but it does not respond${state.error ? `: ${state.error}` : "."}`,
          fix: { label: "Restart" },
        }
    }
  },

  async fix(ctx) {
    let state = await diagnoseMachine(ctx.host)
    if (state.kind === "missing" || state.kind === "old") {
      await ctx.install("podman")
      state = await diagnoseMachine(ctx.host)
      if (state.kind === "missing")
        throw new Error("Podman was installed but cannot be found.")
    }
    if (state.kind === "no-rosetta") {
      ctx.progress("Installing Rosetta… You may be asked for your password.")
      const res = await ctx.host.runElevated("/usr/sbin/softwareupdate", [
        "--install-rosetta",
        "--agree-to-license",
      ])
      if (res.code !== 0)
        throw new Error(
          `Installing Rosetta failed: ${lastLine(res.stderr || res.stdout)}`,
        )
      state = await diagnoseMachine(ctx.host)
    }
    switch (state.kind) {
      case "hyperv-off":
        ctx.progress("Turning on Hyper-V… Confirm the Windows prompt.")
        await elevatedPowerShell(
          ctx,
          [
            "Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart | Out-Null",
            // Lets the user run Hyper-V machines without administrator rights.
            `& ${psQuote(state.podman)} system hyperv-prep`,
          ],
          "Turning on Hyper-V",
        )
        return { needsReboot: true }
      case "not-prepared":
        ctx.progress(
          "Setting up your user account… Confirm the Windows prompt.",
        )
        await elevatedPowerShell(
          ctx,
          [`& ${psQuote(state.podman)} system hyperv-prep`],
          "Setting up your user account",
        )
        return { needsRelogin: true }
      case "no-machine":
        await createMachine(ctx, state.podman)
        return undefined
      case "not-responding":
        ctx.progress("Restarting the virtual machine…")
        await machineCommand(
          ctx,
          state.podman,
          ["stop", MACHINE_NAME],
          MACHINE_START_MS,
        )
        await startMachine(ctx, state.podman)
        return undefined
      case "stopped":
        await startMachine(ctx, state.podman)
        return undefined
      default:
        return undefined
    }
  },
}

async function createMachine(ctx: RequirementContext, podman: string) {
  const { cpus, memoryMiB, diskGiB } = machineResources(
    ctx.host.cpus,
    ctx.host.memoryBytes,
  )
  ctx.progress(
    "Creating the virtual machine for your environments. The first time downloads about 1 GB…",
  )
  await machineCommand(
    ctx,
    podman,
    [
      "init",
      MACHINE_NAME,
      "--cpus",
      String(cpus),
      "--memory",
      String(memoryMiB),
      "--disk-size",
      String(diskGiB),
      // No folders of the computer in the machine: environments live in
      // volumes. On Windows every shared folder also needs a Hyper-V socket
      // entry in the registry; with the default folders (home and C:\)
      // Podman 6.2 still asks for admin rights after hyperv-prep and then
      // runs itself elevated without our environment, which fails.
      "--volume=",
      // No --import-native-ca: every registry has a publicly signed
      // certificate and the network doesn't inspect TLS, so the machine's
      // own trust store is enough.
      "--now",
    ],
    MACHINE_INIT_MS,
  )
}

async function startMachine(ctx: RequirementContext, podman: string) {
  ctx.progress("Starting the virtual machine for your environments…")
  await machineCommand(ctx, podman, ["start", MACHINE_NAME], MACHINE_START_MS)
}

async function machineCommand(
  ctx: RequirementContext,
  podman: string,
  args: string[],
  timeoutMs: number,
): Promise<void> {
  const res = await ctx.host.run(podman, ["machine", ...args], {
    env: machineSettings(ctx.host).env,
    timeoutMs,
  })
  if (res.code !== 0) {
    const done = { init: "created", start: "started", stop: "stopped" }[
      args[0] ?? ""
    ]
    throw new Error(
      `The virtual machine could not be ${done ?? "changed"}: ${lastLine(res.stderr || res.stdout)}`,
    )
  }
}

/** Runs PowerShell statements with administrator rights (one UAC prompt). */
async function elevatedPowerShell(
  ctx: RequirementContext,
  statements: string[],
  what: string,
): Promise<void> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    ...statements,
    "if ($LASTEXITCODE) { exit $LASTEXITCODE }",
  ].join("; ")
  const res = await ctx.host.runElevated("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ])
  if (res.code === 0) return
  throw new Error(
    res.code === 1223
      ? "The Windows prompt was declined."
      : `${what} failed (exit code ${res.code ?? "unknown"}).`,
  )
}
