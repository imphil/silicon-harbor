import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, posix } from "node:path"
import { defaultDevsyHome } from "../devsy/env"

/**
 * Silicon Harbor's own Podman settings on Linux
 * (docs/developer/container-engine-decision.md):
 *
 * - its own container store, with fuse-overlayfs: no copy of each container
 *   image per user mapping. The user's default store keeps whatever it uses;
 *   switching it would need `podman system reset`, which deletes their own
 *   containers (Fedora's Toolbx among them);
 * - crun as the runtime, whatever the distribution defaults to.
 *
 * Devsy and our own podman calls get them through CONTAINERS_STORAGE_CONF
 * (replaces the user's storage.conf) and CONTAINERS_CONF_OVERRIDE (applied on
 * top of the user's containers.conf).
 */

export const FUSE_OVERLAYFS = "/usr/bin/fuse-overlayfs"
export const OCI_RUNTIME = "crun"
/** Oldest Podman we accept; tested with 6.2. */
export const PODMAN_MIN_VERSION = "5.0"

export interface PodmanSettingsInput {
  homeDir: string
  env: NodeJS.ProcessEnv
  userName: string
}

export interface PodmanSettings {
  /** Files to write before the first podman call. */
  files: Array<{ path: string; content: string }>
  /** Environment for every podman call (Devsy's and our own). */
  env: Record<string, string>
  /** Where the container images and containers are stored. */
  graphRoot: string
}

/** A TOML basic string; JSON's escaping is valid TOML for these paths. */
const toml = (value: string) => JSON.stringify(value)

export function linuxPodmanSettings(
  input: PodmanSettingsInput,
): PodmanSettings {
  const { homeDir, env, userName } = input
  const dir = posix.join(defaultDevsyHome("linux", homeDir, env), "podman")
  const dataHome = env.XDG_DATA_HOME || posix.join(homeDir, ".local", "share")
  const graphRoot = posix.join(
    dataHome,
    "silicon-harbor",
    "containers",
    "storage",
  )
  // Podman's own fallback without XDG_RUNTIME_DIR is a directory in /tmp too.
  const runRoot = env.XDG_RUNTIME_DIR
    ? posix.join(env.XDG_RUNTIME_DIR, "silicon-harbor", "containers")
    : `/tmp/silicon-harbor-containers-${userName}`
  const storageConf = posix.join(dir, "storage.conf")
  const containersConf = posix.join(dir, "containers.conf")
  return {
    files: [
      {
        path: storageConf,
        content: [
          "# Written by Silicon Harbor on every start; changes are overwritten.",
          "[storage]",
          'driver = "overlay"',
          `graphroot = ${toml(graphRoot)}`,
          `runroot = ${toml(runRoot)}`,
          "",
          "[storage.options.overlay]",
          `mount_program = ${toml(FUSE_OVERLAYFS)}`,
          "",
        ].join("\n"),
      },
      {
        path: containersConf,
        content: [
          "# Written by Silicon Harbor on every start; changes are overwritten.",
          "[engine]",
          `runtime = ${toml(OCI_RUNTIME)}`,
          "",
        ].join("\n"),
      },
    ],
    env: {
      CONTAINERS_STORAGE_CONF: storageConf,
      CONTAINERS_CONF_OVERRIDE: containersConf,
    },
    graphRoot,
  }
}

/**
 * Writes the settings (on every start: they are ours alone) and returns the
 * environment for podman calls.
 */
export function writeLinuxPodmanSettings(
  input: PodmanSettingsInput,
): Record<string, string> {
  const settings = linuxPodmanSettings(input)
  for (const file of settings.files) {
    mkdirSync(dirname(file.path), { recursive: true })
    writeFileSync(file.path, file.content)
  }
  return settings.env
}
