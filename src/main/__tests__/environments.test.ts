// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Environment, LogLine } from "../../shared/api"
import { DevsyClient } from "../devsy/client"
import {
  BusyError,
  EnvironmentService,
  setupNeverFinished,
} from "../environments"
import { LogStore } from "../log-store"
import { DEFAULT_SETTINGS } from "../settings-store"
import { type Fixture, FixtureCli, fixture } from "./fixtures"

const REPO = "https://github.com/microsoft/vscode-remote-try-python"

const inline = (stdout: string, code = 0, stderr = ""): Fixture => ({
  name: "inline",
  stdout,
  stderr,
  code,
})

/** Command prefix → fixture; later stages can be switched via `set`. */
class Script {
  private readonly map = new Map<string, Fixture>()
  set(prefix: string, f: Fixture | string): this {
    this.map.set(prefix, typeof f === "string" ? fixture(f) : f)
    return this
  }
  respond = (args: string[]): Fixture | undefined => {
    const cmd = args.join(" ")
    let best: string | undefined
    for (const prefix of this.map.keys())
      if (cmd.startsWith(prefix) && (!best || prefix.length > best.length))
        best = prefix
    return best ? this.map.get(best) : undefined
  }
}

const dirs: string[] = []
const services: EnvironmentService[] = []
afterEach(() => {
  for (const s of services.splice(0)) s.stop()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(
  script: Script,
  extra: Partial<ConstructorParameters<typeof EnvironmentService>[0]> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "sh-env-"))
  dirs.push(dir)
  const cli = new FixtureCli(script.respond)
  const snapshots: Environment[][] = []
  const logs: Array<{ id: string; line: LogLine }> = []
  const service = new EnvironmentService({
    client: new DevsyClient(cli),
    logs: new LogStore(join(dir, "logs")),
    settings: () => DEFAULT_SETTINGS,
    onChange: (envs) => snapshots.push(envs),
    onLog: (id, line) => logs.push({ id, line }),
    listIntervalMs: 3_600_000,
    statusIntervalMs: 3_600_000,
    ...extra,
  })
  services.push(service)
  const env = (id: string) => service.get(id)
  const until = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 2000; i++) {
      if (cond()) return
      await new Promise((r) => setTimeout(r, 0))
    }
    throw new Error(`timed out waiting for ${what}`)
  }
  return { cli, service, snapshots, logs, env, until }
}

/** The baseline: docker provider present, nothing else. */
function baseScript(): Script {
  return new Script()
    .set("provider list", "provider-list")
    .set("provider use", "provider-use-docker")
    .set("context set", "s1-context-set")
    .set("workspace task list", inline("[]"))
    .set("workspace list", "d4-list-after-delete")
    .set("workspace logs", "l2-setup-logs-read")
}

describe("EnvironmentService", () => {
  it("creates an environment and reports progress until it runs", async () => {
    const script = baseScript()
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
      .set("workspace status", "e2-status-running")
    const { cli, service, snapshots, logs, env, until } = setup(script)

    const { id } = await service.create({
      repoUrl: REPO,
      name: "try-python",
      ide: "bob",
    })
    expect(id).toBe("try-python")
    expect(env(id)?.state).toBe("busy")
    script.set("workspace list", "d2-list-running")

    await until(() => env(id)?.state === "running", "running")
    const up = cli.calls.find((c) => c[1] === "up")
    expect(up).toEqual([
      "workspace",
      "up",
      REPO,
      "--id",
      "try-python",
      "--display-name",
      "try-python",
      "--ide",
      "bob",
      "--ide-launch",
      "auto",
      "--wait-for",
      "postStartCommand",
      "--detach",
    ])
    // Progress was visible on the way.
    const activeSteps = new Set(
      snapshots.flatMap(
        (s) =>
          s
            .find((e) => e.id === id)
            ?.operation?.steps.filter((st) => st.state === "active")
            .map((st) => st.id) ?? [],
      ),
    )
    expect([...activeSteps]).toEqual(
      expect.arrayContaining(["clone", "start", "prepare", "ide"]),
    )
    // Success clears the operation; the log has the result and the setup output.
    expect(env(id)?.operation).toBeUndefined()
    await until(
      () => logs.some((l) => l.line.text === "── Setup output ──"),
      "setup log",
    )
    expect(logs.map((l) => l.line.text)).toContain("Environment ready.")
    expect(service.getLog(id).length).toBeGreaterThan(5)
  })

  it("shows setup output while the run goes on, each line once", async () => {
    const script = baseScript()
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
      .set("workspace status", "e2-status-running")
    const { cli, service, logs, env, until } = setup(script, {
      setupLogIntervalMs: 1,
    })
    const { id } = await service.create({ repoUrl: REPO, name: "try-python" })
    script.set("workspace list", "d2-list-running")
    await until(() => env(id)?.state === "running", "running")

    const reads = cli.calls.filter((c) => c[1] === "logs")
    expect(reads.length).toBeGreaterThan(1)
    // Every read after the first continues from the previous cursor.
    expect(reads.slice(1).every((c) => c.includes("--after"))).toBe(true)
    const texts = logs.filter((l) => l.id === id).map((l) => l.line.text)
    expect(texts.filter((t) => t === "── Setup output ──")).toHaveLength(1)
    // Each output line exactly as often as the setup history has it, although
    // the fixture answers every poll with the whole history.
    const expected = new Map<string, number>()
    for (const raw of fixture("l2-setup-logs-read").stdout.split("\n")) {
      if (!raw.trim()) continue
      for (const rec of JSON.parse(raw).records ?? [])
        if (rec.kind === "output" && rec.text)
          for (const line of rec.text.replace(/\n$/, "").split("\n"))
            expected.set(line, (expected.get(line) ?? 0) + 1)
    }
    expect(expected.size).toBeGreaterThan(0)
    for (const [line, count] of expected)
      expect(texts.filter((t) => t === line).length, line).toBe(count)
  })

  it("adds and initialises the docker provider on first use", async () => {
    const script = baseScript()
      .set("provider list", inline("{}"))
      .set("provider add", "provider-add-docker")
      .set("provider init", "provider-init-docker")
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
      .set("workspace status", "e2-status-running")
    const { cli, service, env, until } = setup(script)
    const { id } = await service.create({ repoUrl: REPO, name: "try-python" })
    await until(() => env(id)?.operation === undefined, "finish")
    const provider = cli.calls
      .filter((c) => c[0] === "provider")
      .map((c) => c.slice(0, 2).join(" "))
    expect(provider).toEqual([
      "provider list",
      "provider add",
      "provider init",
      "provider use",
    ])
  })

  it("uses the podman provider when told to (Linux)", async () => {
    const script = baseScript()
      .set("provider list", inline("{}"))
      .set("provider add", "provider-add-docker")
      .set("provider init", "provider-init-docker")
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
      .set("workspace status", "e2-status-running")
    const { cli, service, env, until } = setup(script, { provider: "podman" })
    const { id } = await service.create({ repoUrl: REPO, name: "try-python" })
    await until(() => env(id)?.operation === undefined, "finish")
    const provider = cli.calls
      .filter((c) => c[0] === "provider")
      .map((c) => c.slice(0, 3).join(" "))
    expect(provider).toEqual([
      "provider list",
      "provider add podman",
      "provider init podman",
      "provider use podman",
    ])
  })

  it("keeps a failed clone as a placeholder with a Git sign-in error", async () => {
    const script = baseScript()
      .set("workspace up", "i1-clone-fail-submit")
      .set("workspace task logs", "i2-clone-fail-logs")
    const { cli, service, env, until } = setup(script)
    const { id } = await service.create({
      repoUrl:
        "https://github.com/devsy-org/silicon-harbor-does-not-exist-4711",
    })
    await until(() => env(id)?.state === "failed", "failed")
    const op = env(id)?.operation
    expect(op?.state).toBe("failed")
    expect(op?.error?.code).toBe("git-auth")
    expect(op?.steps.find((s) => s.id === "clone")?.state).toBe("failed")

    // The placeholder survives a refresh and deleting it needs no CLI call.
    await service.refreshList()
    expect(env(id)).not.toBeNull()
    const before = cli.calls.length
    await service.delete(id)
    expect(env(id)).toBeNull()
    expect(cli.calls.length).toBe(before)
  })

  it("retries a failed creation with the same id", async () => {
    const script = baseScript()
      .set("workspace up", "i1-clone-fail-submit")
      .set("workspace task logs", "i2-clone-fail-logs")
    const { cli, service, env, until } = setup(script)
    const { id } = await service.create({ repoUrl: REPO, branch: "main" })
    await until(() => env(id)?.state === "failed", "failed")
    await service.startEnv(id)
    await until(
      () =>
        env(id)?.state === "failed" &&
        cli.calls.filter((c) => c[1] === "up").length === 2,
      "retry",
    )
    const ups = cli.calls.filter((c) => c[1] === "up")
    expect(ups[1].slice(0, 5)).toEqual([
      "workspace",
      "up",
      `${REPO}@main`,
      "--id",
      id,
    ])
  })

  it("keeps the repository's name as typed, also when derived", async () => {
    const script = baseScript()
      .set("workspace up", "i1-clone-fail-submit")
      .set("workspace task logs", "i2-clone-fail-logs")
    const { cli, service, env, until } = setup(script)
    const { id } = await service.create({
      repoUrl: "https://github.ibm.com/org/myName",
    })
    expect(id).toBe("myname")
    expect(env(id)?.name).toBe("myName")
    await until(() => env(id)?.state === "failed", "failed")
    const up = cli.calls.find((c) => c[1] === "up") ?? []
    expect(up[up.indexOf("--display-name") + 1]).toBe("myName")
  })

  it("clones into a volume only when creating, if enabled", async () => {
    const script = baseScript()
      .set("workspace up", "i1-clone-fail-submit")
      .set("workspace task logs", "i2-clone-fail-logs")
    const { cli, service, env, until } = setup(script, {
      cloneIntoVolume: true,
    })
    const ups = () => cli.calls.filter((c) => c[1] === "up")
    const { id } = await service.create({ repoUrl: REPO })
    await until(() => env(id)?.state === "failed", "failed")
    // A retried creation is still a creation.
    await service.startEnv(id)
    await until(
      () => env(id)?.state === "failed" && ups().length === 2,
      "retry",
    )
    expect(ups()[0]).toContain("--clone-into-volume")
    expect(ups()[1]).toContain("--clone-into-volume")
  })

  it("turns Devsy's credential forwarding off, passes the environment's credentials and waits for the hooks", async () => {
    const script = baseScript()
      .set("workspace up", "i1-clone-fail-submit")
      .set("workspace task logs", "i2-clone-fail-logs")
    const asked: string[] = []
    const { cli, service, env, until } = setup(script, {
      upCredentials: async (id) => {
        asked.push(id)
        return {
          secrets: ["SH_CA,type=mount,target=EXTRA_CA_CERTS"],
          credentialProxy: `SH_PROXY_WS_${id.toUpperCase()}`,
          env: ["A=1", "B=two=2"],
        }
      },
    })
    const { id } = await service.create({ repoUrl: REPO })
    await until(() => env(id)?.state === "failed", "failed")
    expect(cli.calls).toContainEqual([
      "context",
      "set",
      "-o",
      "SSH_INJECT_GIT_CREDENTIALS=false",
      "-o",
      "SSH_INJECT_GITHUB_CREDENTIALS=false",
      "-o",
      "SSH_INJECT_DOCKER_CREDENTIALS=false",
    ])
    expect(asked).toEqual([id])
    const up = cli.calls.find((c) => c[1] === "up") ?? []
    expect(up[up.indexOf("--secret") + 1]).toBe(
      "SH_CA,type=mount,target=EXTRA_CA_CERTS",
    )
    expect(up[up.indexOf("--credential-proxy") + 1]).toBe(
      `SH_PROXY_WS_${id.toUpperCase()}`,
    )
    expect(
      up.flatMap((a, i) => (a === "--workspace-env" ? [up[i + 1]] : [])),
    ).toEqual(["A=1", "B=two=2"])
    expect(up[up.indexOf("--wait-for") + 1]).toBe("postStartCommand")
  })

  it("fails an up whose credentials can't be prepared, before Devsy runs", async () => {
    const { cli, service, env, until } = setup(baseScript(), {
      upCredentials: async () => {
        throw new Error(
          "Could not prepare the credentials: keyring unavailable",
        )
      },
    })
    const { id } = await service.create({ repoUrl: REPO })
    await until(() => env(id)?.state === "failed", "failed")
    expect(cli.calls.some((c) => c[1] === "up")).toBe(false)
    expect(
      service
        .getLog(id)
        .map((l) => l.text)
        .join("\n"),
    ).toContain("keyring unavailable")
  })

  it("shows the sidecar and tells about adding one", async () => {
    const script = baseScript()
      .set("workspace list", "d2-list-running")
      .set("workspace status", "e2-status-running")
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
    const { service, env, until } = setup(script, {
      sidecar: () => ({ status: "missing" }),
    })
    await service.start()
    await until(() => env("try-python")?.state === "running", "listed")
    expect(env("try-python")?.sidecar).toEqual({ status: "missing" })
    expect(service.running()).toEqual(["try-python"])
    expect(service.known()).toEqual(new Set(["try-python"]))
    await service.openInIde("try-python")
    await until(() => env("try-python")?.state === "running", "opened")
    expect(service.getLog("try-python").map((l) => l.text)).toContain(
      "Adding the credential sidecar: Devsy re-creates the container once (the source is kept).",
    )
  })

  it("does not ask for a volume clone for an existing workspace", async () => {
    const script = baseScript()
      .set("workspace list", "d2-list-running")
      .set("workspace status", "e2-status-running")
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
    const { cli, service, env, until } = setup(script, {
      cloneIntoVolume: true,
    })
    await service.start()
    await until(() => env("try-python")?.state === "running", "listed")
    await service.rebuild("try-python")
    await until(() => cli.calls.some((c) => c[1] === "up"), "rebuild")
    expect(cli.calls.find((c) => c[1] === "up")).not.toContain(
      "--clone-into-volume",
    )
  })

  it("delivers renewed secrets to running environments quietly, without an operation", async () => {
    const script = baseScript()
      .set("workspace list", "d2-list-running")
      .set("workspace status", "e2-status-running")
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
    const { cli, service, env, until, snapshots } = setup(script, {
      upCredentials: async () => ({
        secrets: ["SH_CA,type=mount,target=EXTRA_CA_CERTS"],
        credentialProxy: "SH_PROXY_WS_TRY_PYTHON",
      }),
    })
    await service.start()
    await until(() => env("try-python")?.state === "running", "listed")
    const shownBefore = snapshots.length
    expect(await service.quietUp(["try-python", "unknown"])).toEqual({
      delivered: 1,
      busy: 0,
      failed: 0,
    })
    const up = cli.calls.find((c) => c[1] === "up") ?? []
    expect(up[up.indexOf("--ide-launch") + 1]).toBe("skip")
    expect(up[up.indexOf("--secret") + 1]).toBe(
      "SH_CA,type=mount,target=EXTRA_CA_CERTS",
    )
    expect(up[up.indexOf("--credential-proxy") + 1]).toBe(
      "SH_PROXY_WS_TRY_PYTHON",
    )
    // Not an operation: the list never showed the environment busy.
    expect(
      snapshots
        .slice(shownBefore)
        .some((envs) => envs.some((e) => e.state === "busy")),
    ).toBe(false)
    expect(env("try-python")?.operation).toBeUndefined()
  })

  it("leaves environments busy with an operation for a later delivery", async () => {
    const script = baseScript()
      .set("workspace list", "d2-list-running")
      .set("workspace status", "e2-status-running")
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
    const { service, env, until } = setup(script)
    await service.start()
    await until(() => env("try-python")?.state === "running", "listed")
    void service.rebuild("try-python")
    await until(() => env("try-python")?.state === "busy", "rebuilding")
    expect(await service.quietUp(["try-python"])).toEqual({
      delivered: 0,
      busy: 0,
      failed: 0,
    })
  })

  it("shows a failed image pull on the download step", async () => {
    const script = baseScript()
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "j2-image-fail-logs")
      .set("workspace status", "j3-image-fail-status")
    const { service, env, until } = setup(script)
    const { id } = await service.create({ repoUrl: REPO, name: "image-fail" })
    script.set("workspace list", "j4-image-fail-list")
    await until(() => env(id)?.operation?.state === "failed", "failed op")
    await service.refreshStatuses([id])
    expect(env(id)?.state).toBe("failed")
    expect(env(id)?.operation?.error?.code).toBe("image-access-denied")
    expect(env(id)?.operation?.steps.find((s) => s.id === "start")?.state).toBe(
      "failed",
    )
  })

  it("retries a setup that never finished from a fresh clone", async () => {
    const script = baseScript()
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "j2-image-fail-logs")
      .set("workspace status", "j3-image-fail-status")
    const { cli, service, env, until } = setup(script)
    const { id } = await service.create({ repoUrl: REPO, name: "image-fail" })
    script.set("workspace list", "j4-image-fail-list")
    await until(() => env(id)?.operation?.state === "failed", "failed op")
    await service.refreshList()
    await service.startEnv(id)
    await until(
      () => cli.calls.filter((c) => c[1] === "up").length === 2,
      "retry",
    )
    const retry = cli.calls.filter((c) => c[1] === "up")[1]
    expect(retry.slice(0, 3)).toEqual(["workspace", "up", id])
    expect(retry).toEqual(expect.arrayContaining(["--recreate", "--reset"]))
    expect(env(id)?.operation?.kind).toBe("create")
  })

  it("resets an environment: recreated from a fresh clone", async () => {
    const script = baseScript()
      .set("workspace list", "d2-list-running")
      .set("workspace status", "e2-status-running")
      .set("workspace up", "a-up-submit")
      .set("workspace task logs", "b-task-logs-follow")
    const { cli, service, env, until } = setup(script)
    await service.start()
    await until(() => env("try-python")?.state === "running", "listed")
    await service.reset("try-python")
    await until(() => cli.calls.some((c) => c[1] === "up"), "reset")
    expect(cli.calls.find((c) => c[1] === "up")).toEqual(
      expect.arrayContaining(["try-python", "--recreate", "--reset"]),
    )
    expect(
      env("try-python")?.operation?.steps.find((s) => s.id === "clone")?.state,
    ).not.toBe("skipped")
  })

  it("cancels through the task and reports the environment as not usable", async () => {
    const script = baseScript()
      .set(
        "workspace list",
        inline(
          '[{"id":"cancel-me","source":{"gitRepository":"https://github.com/a/b"}}]',
        ),
      )
      .set("workspace status", "k4-cancel-status")
      .set("workspace up", "k1-cancel-submit")
      .set("workspace task logs", "k2-cancel-logs-follow")
      .set("workspace task cancel", "k3-task-cancel")
    const { cli, service, env, until } = setup(script)
    await service.refreshList()
    await service.startEnv("cancel-me")
    await until(() => cli.calls.some((c) => c[2] === "logs"), "following")
    await service.cancel("cancel-me")
    await until(
      () => env("cancel-me")?.operation?.state === "cancelled",
      "cancelled",
    )
    expect(
      cli.calls.some(
        (c) => c.slice(0, 3).join(" ") === "workspace task cancel",
      ),
    ).toBe(true)
    // Devsy says Running after the cancel; we do not trust it.
    await service.refreshStatuses(["cancel-me"])
    expect(env("cancel-me")?.state).toBe("failed")
  })

  it("stops and deletes an environment", async () => {
    const script = baseScript()
      .set("workspace list", "d2-list-running")
      .set("workspace status", "e2-status-running")
      .set("workspace stop", "f-stop")
      .set("workspace delete", "h-delete")
    const deleted: string[] = []
    const { service, env, until } = setup(script, {
      onDeleted: (id) => deleted.push(id),
    })
    await service.refreshList()
    expect(env("try-python")?.state).toBe("running")

    script.set("workspace status", "e3-status-stopped")
    await service.stopEnv("try-python")
    await until(() => env("try-python")?.state === "stopped", "stopped")

    script
      .set("workspace list", "d4-list-after-delete")
      .set("workspace status", "e4-status-after-delete")
    await service.delete("try-python")
    await until(() => env("try-python") === null, "deleted")
    // Its tokens and sidecar secrets can go.
    expect(deleted).toEqual(["try-python"])
  })

  it("refuses a second operation while one runs", async () => {
    const script = baseScript()
      .set("workspace list", "d3-list-stopped")
      .set("workspace status", "e3-status-stopped")
      .set("workspace up", "g1-restart-submit")
      .set("workspace task logs", "g2-restart-logs-follow")
    const { service, env, until } = setup(script)
    await service.refreshList()
    await service.startEnv("try-python")
    await expect(service.stopEnv("try-python")).rejects.toBeInstanceOf(
      BusyError,
    )
    script.set("workspace status", "e2-status-running")
    await until(() => env("try-python")?.state === "running", "running")
  })

  it("re-attaches to a task that was running before the app started", async () => {
    const script = baseScript()
      .set("workspace list", "d1-list-during-up")
      .set("workspace status", "e1-status-during-up")
      .set("workspace task list", "c-task-list-during-up")
      .set("workspace task logs", "b-task-logs-follow")
    const { cli, service, env, until } = setup(script)
    await service.start()
    expect(cli.calls).toContainEqual([
      "workspace",
      "task",
      "logs",
      "iqauycmxoilv",
      "--follow",
    ])
    script.set("workspace status", "e2-status-running")
    await until(() => env("try-python")?.state === "running", "running")
  })

  it("rejects invalid repository URLs", async () => {
    const { service } = setup(baseScript())
    await expect(
      service.create({ repoUrl: "git@github.ibm.com:a/b.git" }),
    ).rejects.toThrow(/ssh/)
  })
})

describe("setupNeverFinished", () => {
  const line = (extra: Partial<LogLine>): LogLine => ({
    ts: "2026-12-08T08:00:00Z",
    level: "info",
    text: "",
    ...extra,
  })

  it("is true only while no run succeeded after the last setup began", () => {
    const failedSetup = [
      line({ run: "create" }),
      line({ level: "error", outcome: "failed" }),
    ]
    expect(setupNeverFinished(failedSetup)).toBe(true)
    expect(
      setupNeverFinished([
        ...failedSetup,
        line({ run: "rebuild" }),
        line({ outcome: "succeeded" }),
      ]),
    ).toBe(false)
    // A stop that succeeded proves nothing about the setup.
    expect(
      setupNeverFinished([
        ...failedSetup,
        line({ run: "stop" }),
        line({ outcome: "succeeded" }),
      ]),
    ).toBe(true)
  })

  it("treats logs without runs as finished, so files are never replaced", () => {
    expect(setupNeverFinished([line({ text: "── Creating x ──" })])).toBe(false)
    expect(setupNeverFinished([])).toBe(false)
  })
})
