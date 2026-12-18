import type { RequirementStatus } from "../../shared/api"
import {
  FUSE_OVERLAYFS,
  linuxPodmanSettings,
  OCI_RUNTIME,
  PODMAN_MIN_VERSION,
} from "../engine/podman"
import type { Host } from "./host"
import { firstVersion, type Requirement, versionAtLeast } from "./types"

/**
 * Container engine on Linux: rootless Podman on the host
 * (docs/developer/container-engine-decision.md). Windows and macOS use a
 * Podman machine (podman-machine.ts).
 */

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
