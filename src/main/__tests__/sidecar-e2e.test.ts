// @vitest-environment node
/**
 * Opt-in end to end: Silicon Harbor's credential sidecars with the real Devsy
 * CLI (fork, phw.11 or later) and the local Docker, against fake
 * github.ibm.com and Artifactory servers on an internal network (nothing
 * reaches the real ones). Artifactory's token API and gh are faked in-process.
 *
 *   SH_SIDECAR_E2E=1 SH_DEVSY_BIN=<devsy> SH_AGENT_DIR=<dir with devsy-linux-amd64> \
 *     npx vitest run src/main/__tests__/sidecar-e2e.test.ts
 *
 * A throwaway DEVSY_HOME under /tmp with the file secret store; neither
 * ~/.devsy nor ~/.ssh/config is touched. Removes its containers and network.
 */
import { execFileSync } from "node:child_process"
import {
  cpSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer, type Server } from "node:http"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ArtifactoryApi,
  ArtifactoryTokens,
  workspaceSecret,
} from "../credentials/artifactory-tokens"
import { createCa, issueHostCertificate } from "../credentials/ca"
import { GitHubSignIn } from "../credentials/github"
import { GitHubToken } from "../credentials/github-token"
import { LiteLlmKey } from "../credentials/litellm"
import {
  ARTIFACTORY_PLACEHOLDER,
  GITHUB_PLACEHOLDER,
} from "../credentials/placeholders"
import { proxySecret } from "../credentials/proxy-config"
import { CredentialService } from "../credentials/service"
import { HOST_SECRET, Sidecars } from "../credentials/sidecar"
import { DevsyClient } from "../devsy/client"
import { buildCliEnv } from "../devsy/env"
import { CliRunner } from "../devsy/runner"
import { EnvironmentService } from "../environments"
import { LogStore } from "../log-store"
import { DEFAULT_SETTINGS } from "../settings-store"
import { FakeArtifactory } from "./fake-artifactory"
import { FakeHost } from "./fake-host"

const enabled = process.env.SH_SIDECAR_E2E === "1"
// The fake servers; the environment is RHEL 9, as supported (ENV_DOCKERFILE):
// sudo for the hook, su (util-linux) for Devsy to run hooks as the user.
const IMAGE = "mcr.microsoft.com/devcontainers/javascript-node:5-26-trixie"
const ENV_DOCKERFILE = `FROM registry.access.redhat.com/ubi9/ubi-minimal
RUN microdnf module enable -y nodejs:22 && \\
    microdnf install -y nodejs sudo shadow-utils util-linux && microdnf clean all && \\
    useradd -m node && echo 'node ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/node
`
const NET = "shspike-sh-e2e"
const UPSTREAM = "shspike-sh-upstream"
const WS = "sh-e2e"
const SPIKE = resolve(
  __dirname,
  "../../../docs/developer/spikes/credential-sidecar",
)
const HOOK = resolve(
  __dirname,
  "../../../docs/user/reference/secrets-changed.sh",
)
const MINUTE = 60

/** SH_E2E_ENGINE=podman: rootless Podman with Devsy's podman provider. */
const ENGINE = process.env.SH_E2E_ENGINE ?? "docker"

function docker(...args: string[]): string {
  return execFileSync(ENGINE, args, { encoding: "utf8" }).trim()
}

function quiet(fn: () => unknown): void {
  try {
    fn()
  } catch {
    // clean-up of something that may not exist
  }
}

describe.skipIf(!enabled)(
  "credential sidecars: Silicon Harbor + Devsy + Docker",
  () => {
    // The body runs even when skipped: no directories then.
    const work = enabled ? mkdtempSync(join(tmpdir(), "sh-sidecar-e2e-")) : ""
    const home = enabled ? mkdtempSync("/tmp/she-") : "" // short: Devsy puts sockets here
    const accept = join(work, "accept")
    const gh = { token: "gho_e2e_first" }
    let agentServer: Server
    let client: DevsyClient
    let art: FakeArtifactory
    let tokens: ArtifactoryTokens
    let sidecars: Sidecars
    let creds: CredentialService
    let environments: EnvironmentService
    // Devsy's helper image: removed afterwards only if this test pulled it.
    const HELPER = "busybox:latest"
    let hadHelper = true

    /** The upstream accepts exactly these (re-read on every request). */
    function acceptOnly(service: "github" | "artifactory", values: string[]) {
      writeFileSync(join(accept, service), `${values.join("\n")}\n`)
    }

    function liveArtifactoryTokens(): string[] {
      return art.tokens
        .filter((t) => !t.revoked && t.description.endsWith(`:ws:${WS}`))
        .map((t) => t.jwt)
    }

    function devContainer(): string {
      const holder = docker("inspect", "-f", "{{.Id}}", `devsy-${WS}-holder`)
      return docker(
        "ps",
        "-q",
        "--filter",
        `label=sh.devsy.credential-proxy.holder=${holder}`,
      )
    }

    function inEnv(command: string): string {
      return execFileSync(
        ENGINE,
        ["exec", "-u", "node", devContainer(), "bash", "-c", command],
        {
          encoding: "utf8",
        },
      ).trim()
    }

    /** HTTP status of a request from inside the environment (system trust store). */
    function status(url: string, auth?: string): string {
      const header = auth ? `-H 'Authorization: ${auth}'` : ""
      return inEnv(
        `curl -sS -o /dev/null -w '%{http_code}' --max-time 20 ${header} ${url}`,
      )
    }

    const GITHUB_API = "https://github.ibm.com/api/v3/user"
    const ARTIFACTORY_PING =
      "https://eu.artifactory.swg-devops.com/artifactory/api/system/ping"
    const GITHUB_BASIC = `Basic ${Buffer.from(`x:${GITHUB_PLACEHOLDER}`).toString("base64")}`
    const ARTIFACTORY_BEARER = `Bearer ${ARTIFACTORY_PLACEHOLDER}`

    beforeAll(async () => {
      hadHelper = docker("images", "-q", HELPER) !== ""
      const agentDir = process.env.SH_AGENT_DIR as string
      agentServer = createServer((req, res) => {
        createReadStream(join(agentDir, basename(req.url ?? "")))
          .on("error", () => res.writeHead(404).end())
          .pipe(res)
      })
      await new Promise<void>((r) => agentServer.listen(0, "127.0.0.1", r))
      const address = agentServer.address()
      const agentUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/`

      // Fake servers: their certificates come from a stand-in for the public
      // web PKI, which the sidecars trust through upstreamCAs.
      const publicCa = createCa(
        ["github.ibm.com", "eu.artifactory.swg-devops.com"],
        new Date(),
      )
      const serverCert = issueHostCertificate(
        publicCa,
        publicCa.hosts,
        new Date(),
      )
      mkdirSync(join(work, "certs"))
      mkdirSync(accept)
      writeFileSync(join(work, "certs", "server.crt"), serverCert.certificate)
      writeFileSync(join(work, "certs", "server.key"), serverCert.key, {
        mode: 0o644,
      })
      acceptOnly("github", [gh.token])
      acceptOnly("artifactory", [])
      quiet(() => docker("rm", "-f", UPSTREAM))
      quiet(() => docker("network", "rm", NET))
      docker("network", "create", "--driver", "bridge", "--internal", NET)
      docker(
        "run",
        "-d",
        "--name",
        UPSTREAM,
        "--network",
        NET,
        "--network-alias",
        "github.ibm.com",
        "--network-alias",
        "eu.artifactory.swg-devops.com",
        "-v",
        `${join(SPIKE, "upstream")}:/spike/upstream:ro`,
        "-v",
        `${join(work, "certs")}:/certs:ro`,
        "-v",
        `${accept}:/srv/accept:ro`,
        "-e",
        "CERT=/certs/server.crt",
        "-e",
        "KEY=/certs/server.key",
        IMAGE,
        "/spike/upstream/start.sh",
      )

      // The environment: the reference hook, and options the sidecar ignores.
      // Devsy names the container image it builds after this folder (WS-<hash>).
      const source = join(work, WS)
      mkdirSync(join(source, ".devcontainer"), { recursive: true })
      cpSync(HOOK, join(source, ".devcontainer", "secrets-changed.sh"))
      writeFileSync(join(source, ".devcontainer", "Dockerfile"), ENV_DOCKERFILE)
      writeFileSync(
        join(source, ".devcontainer", "devcontainer.json"),
        JSON.stringify({
          name: "sidecar e2e",
          build: { dockerfile: "Dockerfile" },
          runArgs: [
            "--network=bridge",
            "--hostname=ignored.example.com",
            "--init",
          ],
          remoteUser: "node",
          containerEnv: {
            NODE_EXTRA_CA_CERTS: "/run/secrets/EXTRA_CA_CERTS",
          },
          customizations: {
            devsy: {
              onSecretsChangedCommand: "bash .devcontainer/secrets-changed.sh",
            },
          },
        }),
      )

      const cliEnv = buildCliEnv({
        hostEnv: process.env,
        platform: process.platform,
        homeDir: homedir(),
        devsyHome: home,
        extra: {
          DEVSY_AGENT_URL: agentUrl,
          DEVSY_SECRETS_BACKEND: "file",
          DEVSY_SECRETS_PASSPHRASE: "sidecar-e2e-passphrase",
          // Podman's storage, settings and connection (machine), when set.
          ...Object.fromEntries(
            [
              "CONTAINERS_STORAGE_CONF",
              "CONTAINERS_CONF_OVERRIDE",
              "CONTAINER_CONNECTION",
            ].flatMap((name) => {
              const value = process.env[name]
              return value ? [[name, value]] : []
            }),
          ),
        },
      })
      const runner = new CliRunner({
        binaryPath: process.env.SH_DEVSY_BIN as string,
        env: cliEnv,
      })
      client = new DevsyClient(runner)
      art = new FakeArtifactory()
      art.clock.s = Math.floor(Date.now() / 1000)
      tokens = new ArtifactoryTokens({
        store: client,
        api: new ArtifactoryApi({ fetch: art.fetch as typeof fetch }),
        computerId: async () => "e2e000000001",
        nowS: () => art.clock.s,
      })
      const github = new GitHubToken({
        store: client,
        token: async () => gh.token,
        login: async () => "dev",
      })
      sidecars = new Sidecars({
        store: client,
        tokens,
        github,
        litellm: new LiteLlmKey(client),
        control: {
          status: (id) => client.credentialStatus(id),
          sync: (id, secret) => client.credentialSync(id, secret),
        },
        network: NET,
        upstreamCAs: publicCa.root,
      })
      const host = new FakeHost({ platform: "linux" })
      creds = new CredentialService({
        host,
        secrets: client,
        signIn: new GitHubSignIn({ host, onChange: () => {} }),
        tokens,
        sidecars,
        litellm: new LiteLlmKey(client),
        environments: () => environments,
        binDir: join(work, "bin"),
        fetch: art.fetch as typeof fetch,
        onChange: () => {},
      })
      environments = new EnvironmentService({
        client,
        logs: new LogStore(join(work, "logs")),
        settings: () => DEFAULT_SETTINGS,
        onChange: () => {},
        onLog: () => {},
        ideOverride: "none",
        ideLaunch: "skip",
        sshConfigPath: join(work, "ssh_config"),
        upCredentials: (id) => creds.upCredentials(id),
        sidecar: (id) => sidecars.state(id),
        onDeleted: (id) => void creds.environmentDeleted(id),
      })
      await tokens.setup(art.identity, "dev@ibm.com")

      // Create it the way `create` does, from a local folder (create takes Git URLs).
      // Devsy's provider of the same name: docker, or podman (rootless).
      await client.addProvider(ENGINE).catch(() => {})
      await client.initProvider(ENGINE)
      await client.useProvider(ENGINE)
      await client.setContextOptions({
        SSH_INJECT_GIT_CREDENTIALS: "false",
        SSH_INJECT_GITHUB_CREDENTIALS: "false",
        SSH_INJECT_DOCKER_CREDENTIALS: "false",
      })
      const up = await creds.upCredentials(WS)
      const task = await client.submitUp({
        source: source,
        id: WS,
        ide: "none",
        ideLaunch: "skip",
        sshConfigPath: join(work, "ssh_config"),
        waitFor: "postStartCommand",
        ...up,
      })
      let failure = ""
      const code = await client.followTask(task.id, {
        onEnvelope: (e) => {
          if (e.kind === "error") failure = e.message
        },
        onLog: () => {},
        onText: () => {},
      }).done
      expect(failure).toBe("")
      expect(code).toBe(0)
      await environments.refreshList()
      await environments.refreshStatuses()
      acceptOnly("artifactory", liveArtifactoryTokens())
    }, 900_000)

    afterAll(async () => {
      environments?.stop()
      if (client)
        await new Promise<void>((r) => {
          client
            .delete(WS, {
              onEnvelope: () => {},
              onLog: () => {},
              onText: () => {},
            })
            .done.then(
              () => r(),
              () => r(),
            )
        })
      quiet(() => docker("rm", "-f", `devsy-${WS}-holder`, `devsy-${WS}-proxy`))
      quiet(() => docker("rm", "-f", UPSTREAM))
      quiet(() => docker("network", "rm", NET))
      quiet(() => {
        // The environment's container image, built by Devsy, and its helper.
        const images = docker(
          "images",
          "-q",
          "--filter",
          `reference=${WS}-*`,
        ).split("\n")
        for (const image of [...images, ...(hadHelper ? [] : [HELPER])])
          if (image) quiet(() => docker("rmi", image))
      })
      agentServer?.close()
      rmSync(home, { recursive: true, force: true })
      rmSync(work, { recursive: true, force: true })
    }, 300_000)

    it("starts the environment with its sidecar, its network and host name", () => {
      expect(environments.running()).toEqual([WS])
      expect(
        docker(
          "inspect",
          "-f",
          "{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}",
          `devsy-${WS}-holder`,
        ),
      ).toBe(NET)
      expect(inEnv("cat /proc/sys/kernel/hostname")).toBe(
        `${WS}.silicon-harbor.ibm.com`,
      )
      // other runArgs apply (--init)
      expect(inEnv("cat /proc/1/comm")).toBe(
        ENGINE === "podman" ? "podman-init" : "docker-init",
      )
    })

    it("holds placeholders, the CA and the marker; never a real token", () => {
      expect(inEnv("cat /run/secrets/GITHUB_IBM_COM_TOKEN")).toBe(
        GITHUB_PLACEHOLDER,
      )
      expect(inEnv("cat /run/secrets/ARTIFACTORY_TOKEN")).toBe(
        ARTIFACTORY_PLACEHOLDER,
      )
      expect(inEnv("cat /run/secrets/IBM_USER")).toBe("dev@ibm.com")
      expect(inEnv("cat /run/secrets/CREDENTIALS_MANAGED")).toBe("yes")
      expect(inEnv("head -1 /run/secrets/EXTRA_CA_CERTS")).toBe(
        "-----BEGIN CERTIFICATE-----",
      )
      const found = inEnv(
        `grep -rlasF -e '${gh.token}' ${liveArtifactoryTokens()
          .map((t) => `-e '${t}'`)
          .join(" ")} / --exclude-dir=proc --exclude-dir=sys || true`,
      )
      expect(found).toBe("")
    }, 120_000)

    it("swaps the placeholders for the real tokens; without one, nothing", () => {
      expect(status(GITHUB_API, GITHUB_BASIC)).toBe("200")
      expect(status(GITHUB_API, `token ${GITHUB_PLACEHOLDER}`)).toBe("200")
      expect(status(ARTIFACTORY_PING, ARTIFACTORY_BEARER)).toBe("200")
      expect(status(GITHUB_API)).toBe("401")
      expect(status(GITHUB_API, "Bearer something-else")).toBe("401")
      // Node trusts the CA through NODE_EXTRA_CA_CERTS (containerEnv).
      expect(
        inEnv(
          `node -e 'fetch("${GITHUB_API}",{headers:{Authorization:"token ${GITHUB_PLACEHOLDER}"}}).then(r=>console.log(r.status))'`,
        ),
      ).toBe("200")
    })

    it("renews the Artifactory token at half-life and syncs it", async () => {
      const before = liveArtifactoryTokens()
      art.clock.s += 16 * MINUTE
      await creds.tick()
      const after = liveArtifactoryTokens()
      expect(after.length).toBe(before.length + 1)
      acceptOnly("artifactory", after.slice(-1)) // only the new one works now
      expect(status(ARTIFACTORY_PING, ARTIFACTORY_BEARER)).toBe("200")
      expect(sidecars.state(WS)).toMatchObject({ status: "running" })
    }, 120_000)

    it("syncs gh's new token", async () => {
      gh.token = "gho_e2e_second"
      acceptOnly("github", [gh.token])
      expect(status(GITHUB_API, GITHUB_BASIC)).toBe("401")
      await creds.tick()
      expect(status(GITHUB_API, GITHUB_BASIC)).toBe("200")
    }, 120_000)

    it("gives a restarted sidecar its tokens at the next tick", async () => {
      docker("restart", `devsy-${WS}-proxy`)
      expect(await client.credentialStatus(WS)).toBe("waiting")
      await creds.tick()
      expect(await client.credentialStatus(WS)).toBe("running")
      expect(status(GITHUB_API, GITHUB_BASIC)).toBe("200")
    }, 120_000)

    it("delivers a new configuration with a quiet up, keeping the container", async () => {
      const container = devContainer()
      await client.deleteSecret(HOST_SECRET) // as if the host certificate came due
      await creds.tick()
      expect(devContainer()).toBe(container)
      expect(status(ARTIFACTORY_PING, ARTIFACTORY_BEARER)).toBe("200")
    }, 600_000)

    it("deletes: the environment's tokens are revoked, its secrets and sidecar gone", async () => {
      await environments.delete(WS)
      for (let i = 0; i < 600 && environments.get(WS); i++)
        await new Promise((r) => setTimeout(r, 500))
      expect(environments.get(WS)).toBeNull()
      for (let i = 0; i < 60 && liveArtifactoryTokens().length > 0; i++)
        await new Promise((r) => setTimeout(r, 500))
      expect(liveArtifactoryTokens()).toEqual([])
      // The clean-up runs after the deletion (onDeleted); wait for it.
      let names: string[] = []
      for (let i = 0; i < 60; i++) {
        names = (await client.listSecrets()).map((e) => e.name)
        if (!names.includes(proxySecret(WS))) break
        await new Promise((r) => setTimeout(r, 500))
      }
      expect(names).not.toContain(proxySecret(WS))
      expect(names).not.toContain(workspaceSecret(WS))
      expect(docker("ps", "-aq", "--filter", `name=devsy-${WS}-`)).toBe("")
    }, 600_000)
  },
)
