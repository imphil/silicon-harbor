import { posix, win32 } from "node:path"
import type { RequirementStatus } from "../../shared/api"
import {
  FUSE_OVERLAYFS,
  linuxPodmanSettings,
  OCI_RUNTIME,
  PODMAN_MIN_VERSION,
} from "../engine/podman"
import type { Host } from "./host"
import {
  firstVersion,
  type Requirement,
  type RequirementContext,
  versionAtLeast,
} from "./types"

/**
 * Container engine.
 * - macOS / Windows: Rancher Desktop with the dockerd (moby) engine.
 * - Linux: rootless Podman (docs/developer/container-engine-decision.md).
 */

const STARTUP_WAIT_MS = 3 * 60_000
const POLL_MS = 3_000

// ---------------------------------------------------------------------------
// Rancher Desktop (macOS, Windows)

const MAC_APP_DIRS = ["/Applications", "~/Applications"]

async function rancherPaths(
  host: Host,
): Promise<{ app?: string; rdctl?: string; binDir?: string }> {
  if (host.platform === "darwin") {
    for (const dir of MAC_APP_DIRS) {
      const app = posix.join(
        dir.replace("~", host.homeDir),
        "Rancher Desktop.app",
      )
      if (await host.exists(app)) {
        const binDir = posix.join(
          app,
          "Contents/Resources/resources/darwin/bin",
        )
        const rdctl =
          (await host.which("rdctl", [posix.join(host.homeDir, ".rd/bin")])) ??
          posix.join(binDir, "rdctl")
        return { app, rdctl, binDir }
      }
    }
    return {}
  }

  // Windows: per-user (default) or per-machine install.
  const roots = [
    host.env.LOCALAPPDATA &&
      win32.join(host.env.LOCALAPPDATA, "Programs", "Rancher Desktop"),
    host.env.ProgramFiles &&
      win32.join(host.env.ProgramFiles, "Rancher Desktop"),
    host.env.PROGRAMFILES &&
      win32.join(host.env.PROGRAMFILES, "Rancher Desktop"),
  ].filter((p): p is string => Boolean(p))
  for (const root of roots) {
    const binDir = win32.join(root, "resources", "resources", "win32", "bin")
    const rdctl = win32.join(binDir, "rdctl.exe")
    if (await host.exists(rdctl)) return { app: root, rdctl, binDir }
  }
  const rdctl = await host.which("rdctl")
  return rdctl ? { rdctl, app: rdctl, binDir: win32.dirname(rdctl) } : {}
}

type RancherState =
  | { kind: "missing" }
  | { kind: "stopped"; rdctl: string; version?: string }
  | { kind: "wrong-engine"; rdctl: string; engine: string; version?: string }
  | { kind: "not-responding"; rdctl: string; version?: string; error: string }
  | { kind: "ok"; version?: string }

async function dockerInfo(
  host: Host,
  extraDirs: string[],
): Promise<{ ok: boolean; version?: string; error: string }> {
  const docker = (await host.which("docker", extraDirs)) ?? "docker"
  const res = await host.run(
    docker,
    ["info", "--format", "{{.ServerVersion}}"],
    { timeoutMs: 20_000 },
  )
  const out = res.stdout.trim()
  if (res.code === 0 && out)
    return { ok: true, version: firstVersion(out) ?? out, error: "" }
  return {
    ok: false,
    error: (res.stderr || res.stdout).trim().split(/\r?\n/).slice(-1)[0] ?? "",
  }
}

async function rancherVersion(
  host: Host,
  app: string | undefined,
  rdctl: string,
): Promise<string | undefined> {
  if (host.platform === "darwin" && app) {
    const res = await host.run("/usr/bin/defaults", [
      "read",
      posix.join(app, "Contents/Info"),
      "CFBundleShortVersionString",
    ])
    if (res.code === 0) return firstVersion(res.stdout)
  }
  const res = await host.run(rdctl, ["version"])
  return res.code === 0 ? firstVersion(res.stdout) : undefined
}

export async function diagnoseRancher(host: Host): Promise<RancherState> {
  const paths = await rancherPaths(host)
  if (!paths.rdctl) return { kind: "missing" }
  const { rdctl } = paths
  const version = await rancherVersion(host, paths.app, rdctl)

  const settings = await host.run(rdctl, ["list-settings"], {
    timeoutMs: 20_000,
  })
  if (settings.code !== 0) return { kind: "stopped", rdctl, version }
  let engine = "unknown"
  try {
    const parsed = JSON.parse(settings.stdout) as {
      containerEngine?: { name?: string }
    }
    engine = parsed.containerEngine?.name ?? "unknown"
  } catch {
    // unexpected output: treat like not running
    return { kind: "stopped", rdctl, version }
  }
  if (engine !== "moby") return { kind: "wrong-engine", rdctl, engine, version }

  const extra = [
    paths.binDir,
    host.platform === "darwin"
      ? posix.join(host.homeDir, ".rd/bin")
      : undefined,
  ].filter((d): d is string => Boolean(d))
  const info = await dockerInfo(host, extra)
  if (!info.ok)
    return { kind: "not-responding", rdctl, version, error: info.error }
  return { kind: "ok", version }
}

async function waitForDocker(
  ctx: RequirementContext,
  rdctlDir: string | undefined,
): Promise<void> {
  const extra = [
    rdctlDir,
    ctx.host.platform === "darwin"
      ? posix.join(ctx.host.homeDir, ".rd/bin")
      : undefined,
  ].filter((d): d is string => Boolean(d))
  const deadline = STARTUP_WAIT_MS / POLL_MS
  for (let i = 0; i < deadline; i++) {
    if ((await dockerInfo(ctx.host, extra)).ok) return
    await ctx.sleep(POLL_MS)
  }
  // Not fatal: the next check shows "starting" until it is up.
}

const START_ARGS = [
  "start",
  "--container-engine.name=moby",
  "--application.start-in-background",
]

export const rancherDesktop: Requirement = {
  id: "container-engine",

  async check(ctx): Promise<RequirementStatus> {
    const state = await diagnoseRancher(ctx.host)
    const base = { id: "container-engine" as const, title: "Rancher Desktop" }
    switch (state.kind) {
      case "missing":
        return {
          ...base,
          state: "missing",
          detail: "Not installed. Runs your environments.",
          fix: { label: "Install" },
        }
      case "stopped":
        return {
          ...base,
          state: "warn",
          version: state.version,
          detail: "Installed, but not running.",
          fix: { label: "Start", automatic: true },
        }
      case "wrong-engine":
        return {
          ...base,
          state: "warn",
          version: state.version,
          detail: `Uses the wrong engine (${state.engine}). Silicon Harbor needs dockerd.`,
          fix: { label: "Switch to dockerd" },
        }
      case "not-responding":
        return {
          ...base,
          state: "warn",
          version: state.version,
          detail:
            "Running, but the engine does not respond yet. It may still be starting.",
          fix: { label: "Restart" },
        }
      case "ok":
        return {
          ...base,
          state: "ok",
          version: state.version,
          detail: "Running with dockerd (moby).",
        }
    }
  },

  async fix(ctx) {
    const { host } = ctx
    let state = await diagnoseRancher(host)
    if (state.kind === "missing") {
      await ctx.install("rancher-desktop")
      state = await diagnoseRancher(host)
      if (state.kind === "missing")
        throw new Error("Rancher Desktop was installed but cannot be found.")
    }
    if (state.kind === "ok") return undefined
    const paths = await rancherPaths(host)
    const rdctl = state.rdctl
    if (state.kind === "wrong-engine") {
      ctx.progress("Switching Rancher Desktop to dockerd…")
      const res = await host.run(
        rdctl,
        ["set", "--container-engine.name=moby"],
        { timeoutMs: 120_000 },
      )
      if (res.code !== 0)
        throw new Error(
          `Could not switch the engine: ${(res.stderr || res.stdout).trim()}`,
        )
    } else if (state.kind === "not-responding") {
      ctx.progress("Restarting Rancher Desktop…")
      await host.run(rdctl, ["shutdown"], { timeoutMs: 120_000 })
      const res = await host.run(rdctl, START_ARGS, { timeoutMs: 120_000 })
      if (res.code !== 0)
        throw new Error(
          `Could not start Rancher Desktop: ${(res.stderr || res.stdout).trim()}`,
        )
    } else {
      ctx.progress("Starting Rancher Desktop…")
      const res = await host.run(rdctl, START_ARGS, { timeoutMs: 120_000 })
      if (res.code !== 0)
        throw new Error(
          `Could not start Rancher Desktop: ${(res.stderr || res.stdout).trim()}`,
        )
    }
    ctx.progress(
      "Waiting for the engine to start. The first start can take a few minutes…",
    )
    await waitForDocker(ctx, paths.binDir)
    return undefined
  },
}

// ---------------------------------------------------------------------------
// Podman (Linux): rootless, with Silicon Harbor's own settings (engine/podman.ts)

/** Linux user names we pass to a shell (defensive: no shell metacharacters). */
const USER_NAME = /^[a-z_][a-z0-9_.-]{0,31}\$?$/i

export async function isFedora(host: Host): Promise<boolean> {
  const text = await host.readText("/etc/os-release")
  if (!text) return false
  const id = /^ID="?([^"\n]*)"?/m.exec(text)?.[1] ?? ""
  const like = /^ID_LIKE="?([^"\n]*)"?/m.exec(text)?.[1] ?? ""
  return id === "fedora" || like.split(/\s+/).includes("fedora")
}

/** The packages a Linux computer needs (same names on Fedora, openSUSE, Ubuntu). */
const PODMAN_PACKAGES = ["podman", "crun", "fuse-overlayfs"]
/** Subordinate IDs added for a user without any: one 16-bit range. */
const SUBID_COUNT = 65536
const SUBID_FIRST = 100000

type PodmanState =
  | { kind: "missing"; fedora: boolean; packages: string[] }
  | { kind: "old"; fedora: boolean; version: string }
  | { kind: "not-responding"; version: string; error: string }
  | { kind: "no-subids"; version: string }
  | { kind: "no-linger"; version: string }
  | { kind: "ok"; version: string }

function lastLine(text: string): string {
  return text.trim().split(/\r?\n/).slice(-1)[0] ?? ""
}

/** The parts of `podman info --format {{json .}}` the check reads. */
interface PodmanInfo {
  host?: {
    ociRuntime?: { name?: string }
    idMappings?: { uidmap?: unknown[] | null }
  }
}

export async function diagnosePodman(host: Host): Promise<PodmanState> {
  const podman = await host.which("podman")
  const packages = [
    podman ? undefined : "podman",
    (await host.which("crun")) ? undefined : "crun",
    (await host.exists(FUSE_OVERLAYFS)) ? undefined : "fuse-overlayfs",
  ].filter((name): name is string => Boolean(name))
  if (!podman || packages.length > 0)
    return { kind: "missing", fedora: await isFedora(host), packages }

  const versionRun = await host.run(podman, ["--version"])
  const version = firstVersion(versionRun.stdout) ?? ""
  if (!versionAtLeast(version, PODMAN_MIN_VERSION))
    return { kind: "old", fedora: await isFedora(host), version }

  const settings = linuxPodmanSettings(host)
  const info = await host.run(podman, ["info", "--format", "{{json .}}"], {
    env: settings.env,
    timeoutMs: 30_000,
  })
  let parsed: PodmanInfo | undefined
  try {
    parsed =
      info.code === 0 ? (JSON.parse(info.stdout) as PodmanInfo) : undefined
  } catch {
    parsed = undefined
  }
  if (!parsed)
    return {
      kind: "not-responding",
      version,
      error: lastLine(info.stderr || info.stdout),
    }
  const runtime = parsed.host?.ociRuntime?.name ?? ""
  if (runtime !== OCI_RUNTIME)
    return {
      kind: "not-responding",
      version,
      error: `it runs containers with ${runtime || "an unknown runtime"} instead of ${OCI_RUNTIME}`,
    }
  // Without subordinate IDs, rootless Podman maps only the user itself.
  if ((parsed.host?.idMappings?.uidmap?.length ?? 0) < 2)
    return { kind: "no-subids", version }

  const linger = await host.run("loginctl", [
    "show-user",
    host.userName,
    "--property=Linger",
    "--value",
  ])
  if (linger.code === 0 && linger.stdout.trim() !== "yes")
    return { kind: "no-linger", version }
  return { kind: "ok", version }
}

/**
 * The /etc/subuid and /etc/subgid line for a user without subordinate IDs:
 * the first range after every range already given out, in either file.
 */
export function nextSubidEntry(
  userName: string,
  subuid: string,
  subgid: string,
): string {
  let start = SUBID_FIRST
  for (const line of `${subuid}\n${subgid}`.split(/\r?\n/)) {
    const [, first, count] = line.trim().split(":")
    const end = Number(first) + Number(count)
    if (Number.isSafeInteger(end) && end > start) start = end
  }
  return `${userName}:${start}:${SUBID_COUNT}`
}

const TITLE = "Container engine"

export const linuxPodman: Requirement = {
  id: "container-engine",

  async check(ctx): Promise<RequirementStatus> {
    const state = await diagnosePodman(ctx.host)
    const base = { id: "container-engine" as const, title: TITLE }
    if (state.kind === "ok") ctx.resolvePending()
    switch (state.kind) {
      case "ok":
        return {
          ...base,
          state: "ok",
          version: state.version,
          detail: "Podman is ready.",
        }
      case "missing":
        return state.fedora
          ? {
              ...base,
              state: "missing",
              detail: "Podman is not installed. It runs your environments.",
              fix: { label: "Install" },
            }
          : {
              ...base,
              state: "missing",
              detail: `Install ${state.packages.join(", ")} with your distribution's package manager.`,
            }
      case "old":
        return {
          ...base,
          state: "warn",
          version: state.version,
          detail: `Podman ${state.version} is too old; Silicon Harbor needs ${PODMAN_MIN_VERSION} or later.`,
          ...(state.fedora ? { fix: { label: "Update" } } : {}),
        }
      case "not-responding":
        return {
          ...base,
          state: "warn",
          version: state.version,
          detail: `Podman is installed, but it does not work${state.error ? `: ${state.error}` : "."}`,
        }
      case "no-subids":
        return {
          ...base,
          state: "warn",
          version: state.version,
          detail: "Your user account is not set up for containers yet.",
          fix: { label: "Set up" },
        }
      case "no-linger":
        return {
          ...base,
          state: "warn",
          version: state.version,
          detail: "Your environments stop when you log out.",
          fix: { label: "Keep them running" },
        }
    }
  },

  async fix(ctx) {
    const { host } = ctx
    if (!USER_NAME.test(host.userName))
      throw new Error("Unexpected user name; set up Podman manually.")

    let state = await diagnosePodman(host)
    if (state.kind === "missing" || state.kind === "old") {
      if (!state.fedora)
        throw new Error("Automatic installation is only available on Fedora.")
      ctx.progress(
        state.kind === "missing"
          ? "Installing Podman… You may be asked for your password."
          : "Updating Podman… You may be asked for your password.",
      )
      await elevated(
        host,
        state.kind === "missing"
          ? `dnf install -y ${PODMAN_PACKAGES.join(" ")}`
          : `dnf upgrade -y ${PODMAN_PACKAGES.join(" ")}`,
        "Installing Podman",
      )
      state = await diagnosePodman(host)
    }

    if (state.kind === "no-subids") {
      ctx.progress(
        "Setting up your user account… You may be asked for your password.",
      )
      const entry = nextSubidEntry(
        host.userName,
        (await host.readText("/etc/subuid")) ?? "",
        (await host.readText("/etc/subgid")) ?? "",
      )
      await elevated(
        host,
        `printf '%s\\n' '${entry}' >>/etc/subuid && printf '%s\\n' '${entry}' >>/etc/subgid`,
        "Setting up your user account",
      )
      // Rootless Podman picks up new mappings only after a migrate.
      await host.run("podman", ["system", "migrate"], {
        env: linuxPodmanSettings(host).env,
        timeoutMs: 60_000,
      })
      state = await diagnosePodman(host)
    }

    if (state.kind === "no-linger") {
      ctx.progress("Keeping your environments running after you log out…")
      // Allowed for one's own user without a password on most systems.
      const own = await host.run("loginctl", ["enable-linger"])
      if (own.code !== 0)
        await elevated(
          host,
          `loginctl enable-linger '${host.userName}'`,
          "Keeping your environments running",
        )
    }
    return undefined
  },
}

/** Runs a shell command with administrator rights (one password prompt). */
async function elevated(
  host: Host,
  command: string,
  what: string,
): Promise<void> {
  const res = await host.runElevated("/bin/sh", ["-c", command])
  if (res.code === 0) return
  throw new Error(
    res.code === 126 || res.code === 127
      ? "Administrator rights were not granted."
      : `${what} failed: ${lastLine(res.stderr || res.stdout)}`,
  )
}
