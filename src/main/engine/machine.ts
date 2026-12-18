import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, posix, win32 } from "node:path"
import { defaultDevsyHome } from "../devsy/env"

/**
 * Silicon Harbor's own Podman machine on Windows (and later macOS)
 * (docs/developer/container-engine-decision.md): a rootless machine named
 * `silicon-harbor`, created and checked by Silicon Harbor, next to any
 * machines of the user's own.
 *
 * Every podman call (Devsy's and ours) gets CONTAINER_CONNECTION, so it
 * reaches this machine whatever the user's default connection is, and
 * CONTAINERS_CONF_OVERRIDE with the machine provider: Podman lists and starts
 * only the machines of the configured provider, and on Windows its default
 * is WSL.
 */

export const MACHINE_NAME = "silicon-harbor"

/**
 * Oldest Podman we accept with a machine; tested with 6.2. Podman 6 dropped
 * Intel Macs, which stay on 5.8 (fixes until June 2027).
 */
export function machinePodmanMinVersion(
  platform: NodeJS.Platform,
  arch: string,
): string {
  return platform === "darwin" && arch === "x64" ? "5.8" : "6.0"
}

export type MachineProvider = "hyperv" | "applehv"

export interface MachineSettingsInput {
  platform: NodeJS.Platform
  arch: string
  homeDir: string
  env: NodeJS.ProcessEnv
}

export interface MachineSettings {
  provider: MachineProvider
  files: Array<{ path: string; content: string }>
  /** Environment for every podman call (Devsy's and our own). */
  env: Record<string, string>
}

export function machineSettings(input: MachineSettingsInput): MachineSettings {
  const windows = input.platform === "win32"
  const join = windows ? win32.join : posix.join
  const dir = join(
    defaultDevsyHome(input.platform, input.homeDir, input.env),
    "podman",
  )
  const provider: MachineProvider = windows ? "hyperv" : "applehv"
  const containersConf = join(dir, "containers.conf")
  const lines = [
    "# Written by Silicon Harbor on every start; changes are overwritten.",
    "[machine]",
    `provider = "${provider}"`,
  ]
  // x86 containers on Apple Silicon through Rosetta (opt-in in Podman).
  if (provider === "applehv" && input.arch === "arm64")
    lines.push("rosetta = true")
  return {
    provider,
    files: [{ path: containersConf, content: `${lines.join("\n")}\n` }],
    env: {
      CONTAINERS_CONF_OVERRIDE: containersConf,
      CONTAINER_CONNECTION: MACHINE_NAME,
    },
  }
}

/** Writes the settings and returns the environment for podman calls. */
export function writeMachineSettings(
  input: MachineSettingsInput,
): Record<string, string> {
  const settings = machineSettings(input)
  for (const file of settings.files) {
    mkdirSync(dirname(file.path), { recursive: true })
    writeFileSync(file.path, file.content)
  }
  return settings.env
}

export interface MachineResources {
  cpus: number
  memoryMiB: number
  diskGiB: number
}

/**
 * The machine's size, from the computer's: half the processors (at least 2,
 * but never more than the computer has; Podman refuses that) and half the
 * memory (4–16 GiB), and a disk that only takes the space it uses.
 */
export function machineResources(
  cpus: number,
  memoryBytes: number,
): MachineResources {
  const halfMiB = Math.floor(memoryBytes / 2 / 1024 / 1024 / 512) * 512
  return {
    cpus: Math.min(Math.max(1, cpus), Math.max(2, Math.floor(cpus / 2))),
    memoryMiB: Math.min(16384, Math.max(4096, halfMiB)),
    diskGiB: 200,
  }
}
