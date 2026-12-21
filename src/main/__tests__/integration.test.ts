// @vitest-environment node
/**
 * Opt-in end-to-end check against the real Devsy CLI and the local Docker:
 *
 *   SH_INTEGRATION=1 SH_DEVSY_BIN=resources/bin/linux-x64/devsy \
 *     npx vitest run src/main/__tests__/integration.test.ts
 *
 * Creates, stops and deletes a public example environment in a throwaway
 * DEVSY_HOME under /tmp (short path: socket limit), with --ide none and a
 * private ssh config, so neither ~/.devsy nor ~/.ssh/config is touched.
 *
 * SH_E2E_ENGINE=podman: rootless Podman as on Linux, with the podman provider
 * and Silicon Harbor's Podman settings (engine/podman.ts), but a throwaway
 * store under /var/tmp, removed afterwards.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs"
import { homedir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import type { Environment } from "../../shared/api"
import { CLAUDE_CODE_ENV } from "../credentials/litellm"
import { DevsyClient } from "../devsy/client"
import { buildCliEnv } from "../devsy/env"
import { CliRunner } from "../devsy/runner"
import { writeLinuxPodmanSettings } from "../engine/podman"
import { type EngineProvider, EnvironmentService } from "../environments"
import { LogStore } from "../log-store"
import { DEFAULT_SETTINGS } from "../settings-store"

const enabled = process.env.SH_INTEGRATION === "1"
const ENGINE: EngineProvider =
  process.env.SH_E2E_ENGINE === "podman" ? "podman" : "docker"
const REPO = "https://github.com/microsoft/vscode-remote-try-python"

function fingerprint(path: string): string {
  if (!existsSync(path)) return "missing"
  const s = statSync(path)
  if (s.isDirectory()) return `dir:${s.mtimeMs}`
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

describe.skipIf(!enabled)(`integration: real Devsy + ${ENGINE}`, () => {
  const home = enabled ? mkdtempSync("/tmp/sh-") : "" // the body runs even when skipped
  // Podman: Silicon Harbor's settings, with the store in throwaway folders.
  const store =
    enabled && ENGINE === "podman" ? mkdtempSync("/var/tmp/sh-") : ""
  const engineEnv = store
    ? writeLinuxPodmanSettings({
        homeDir: homedir(),
        env: {
          ...process.env,
          SH_DEVSY_HOME: join(home, "devsy"),
          XDG_DATA_HOME: join(store, "data"),
          XDG_RUNTIME_DIR: join(store, "run"),
        },
        userName: userInfo().username,
      })
    : {}
  const guarded = [join(homedir(), ".devsy"), join(homedir(), ".ssh", "config")]
  const before = guarded.map(fingerprint)
  let service: EnvironmentService | undefined
  let runner: CliRunner | undefined

  afterAll(() => {
    service?.stop()
    runner?.killAll()
    if (store) {
      const podman = (...args: string[]) =>
        spawnSync("podman", args, { env: { ...process.env, ...engineEnv } })
      podman("system", "reset", "--force")
      // A fuse-overlayfs mount can outlive the reset in Podman's namespace.
      podman(
        "unshare",
        "sh",
        "-c",
        'umount -l "$1"/data/silicon-harbor/containers/storage/overlay; rm -rf "$1"',
        "sh",
        store,
      )
      // Podman recreates an empty store when it starts with these settings.
      rmSync(store, { recursive: true, force: true })
    }
    rmSync(home, { recursive: true, force: true })
    expect(guarded.map(fingerprint)).toEqual(before)
  })

  it(
    "creates, stops and deletes an environment",
    async () => {
      const bin = resolve(
        process.env.SH_DEVSY_BIN ?? "resources/bin/linux-x64/devsy",
      )
      const cliEnv = buildCliEnv({
        hostEnv: process.env,
        platform: process.platform,
        homeDir: homedir(),
        devsyHome: join(home, "devsy"),
        extra: engineEnv,
      })
      runner = new CliRunner({ binaryPath: bin, env: cliEnv })
      // What a shell in the environment sees of Silicon Harbor's variables.
      const shellEnv = (id: string) =>
        spawnSync(
          bin,
          [
            "workspace",
            "ssh",
            id,
            "--command",
            "printenv ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN",
          ],
          { env: cliEnv, encoding: "utf8", timeout: 120_000 },
        ).stdout.trim()
      const expectedEnv = CLAUDE_CODE_ENV.map((a) => a.split("=")[1]).join("\n")
      const states: string[] = []
      let latest: Environment | undefined
      service = new EnvironmentService({
        client: new DevsyClient(runner),
        logs: new LogStore(join(home, "logs")),
        settings: () => DEFAULT_SETTINGS,
        provider: ENGINE,
        ideOverride: "none",
        ideLaunch: "skip",
        sshConfigPath: join(home, "ssh_config"),
        // Only the variables: no sidecar (that is sidecar-e2e.test.ts).
        upCredentials: async () => ({ secrets: [], env: [...CLAUDE_CODE_ENV] }),
        listIntervalMs: 3_600_000,
        statusIntervalMs: 3_600_000,
        onChange: (envs) => {
          latest = envs.find((e) => e.id === "sh-it-try-python")
          const summary = latest
            ? `${latest.state}:${latest.operation?.steps.find((s) => s.state === "active")?.id ?? "-"}`
            : "gone"
          if (states.at(-1) !== summary) states.push(summary)
        },
        onLog: () => {},
      })
      const until = async (cond: () => boolean, what: string, ms: number) => {
        const end = Date.now() + ms
        while (!cond()) {
          if (Date.now() > end)
            throw new Error(
              `timed out waiting for ${what}; states: ${states.join(" → ")}; log: ${service
                ?.getLog("sh-it-try-python")
                .slice(-15)
                .map((l) => l.text)
                .join(" | ")}`,
            )
          await new Promise((r) => setTimeout(r, 250))
        }
      }

      const { id } = await service.create({
        repoUrl: REPO,
        name: "sh-it-try-python",
      })
      expect(id).toBe("sh-it-try-python")
      await until(
        () => latest?.state === "running" && !latest.operation,
        "running",
        600_000,
      )
      if (store) {
        // It runs in Silicon Harbor's own Podman store.
        const ps = spawnSync("podman", ["ps", "--format", "{{.Labels}}"], {
          env: { ...process.env, ...engineEnv },
          encoding: "utf8",
        })
        expect(ps.stdout).toContain("dev.containers.id=")
      }
      expect(shellEnv(id)).toBe(expectedEnv)

      await service.stopEnv(id)
      await until(
        () => latest?.state === "stopped" && !latest.operation,
        "stopped",
        120_000,
      )

      await service.startEnv(id)
      await until(
        () => latest?.state === "running" && !latest.operation,
        "restarted",
        300_000,
      )
      // The same variables again on the next up: still one value each.
      expect(shellEnv(id)).toBe(expectedEnv)

      await service.delete(id)
      await until(() => service?.get(id) === null, "deleted", 120_000)

      // The visible progress went through the expected steps.
      expect(states).toEqual(
        expect.arrayContaining([
          "busy:clone",
          "busy:start",
          "busy:prepare",
          "running:-",
          "stopped:-",
        ]),
      )
      console.log(`states: ${states.join(" → ")}`)
    },
    20 * 60_000,
  )
})
