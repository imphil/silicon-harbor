// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import type { CredentialsStatus } from "../../shared/api"
import {
  ARTIFACTORY_CHECK_URL,
  checkArtifactoryToken,
} from "../credentials/artifactory"
import {
  checkGitHubAccount,
  GitHubSignIn,
  parseApiResponse,
  parseSignInLine,
} from "../credentials/github"
import {
  ICR_REGISTRY,
  icrCheck,
  icrGet,
  parseAccount,
} from "../credentials/ibmcloud"
import {
  CLAUDE_CODE_ENV,
  checkLiteLlmKey,
  LITELLM_API_URL,
  LITELLM_CHECK_URL,
  LITELLM_KEY_INFO_URL,
  LiteLlmKey,
} from "../credentials/litellm"
import {
  ARTIFACTORY_PLACEHOLDER,
  GITHUB_PLACEHOLDER,
  LITELLM_PLACEHOLDER,
} from "../credentials/placeholders"
import { type ProxyConfig, proxySecret } from "../credentials/proxy-config"
import { CredentialService } from "../credentials/service"
import { FakeArtifactory, FakeStore, jwt, tokensFor } from "./fake-artifactory"
import { FakeHost, type FakeProcess, fail, ok } from "./fake-host"
import { FakeEnvironments, sidecarWorld } from "./fake-sidecar"

/** IBM's LiteLLM gateway: the keys it accepts, and when each expires. */
class FakeLiteLlm {
  keys = new Map<string, { expires: string | null }>()
  offline = false
  /** /key/info refused, as for keys limited to model calls. */
  noKeyInfo = false
  requests: string[] = []

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    this.requests.push(url)
    if (this.offline)
      throw new TypeError("fetch failed", { cause: new Error("ETIMEDOUT") })
    const auth = new Headers(init?.headers).get("authorization") ?? ""
    const key = this.keys.get(auth.replace(/^Bearer /, ""))
    if (!key)
      return Response.json(
        {
          error: {
            message: "Authentication Error, Invalid proxy server token passed.",
          },
        },
        { status: 401 },
      )
    if (url === LITELLM_CHECK_URL)
      return Response.json({ data: [{ id: "claude-sonnet-4-6" }] })
    if (url === LITELLM_KEY_INFO_URL && !this.noKeyInfo)
      return Response.json({ key: "x", info: { expires: key.expires } })
    return Response.json({ error: "not allowed" }, { status: 403 })
  }
}

const GH = "/usr/bin/gh"
const BIN_DIR = "/home/dev/.local/bin"
const ICR = `${BIN_DIR}/docker-credential-icr`

/** docker-credential-icr check's answer. */
function icrAccount(fields: Record<string, string>): string {
  return JSON.stringify({ ServerURL: "icr.io", ...fields })
}
const HOSTS = "/home/dev/.config/gh/hosts.yml"
const SIGNED_IN = "github.ibm.com:\n    user: dev\n"
const USER_RESPONSE = [
  "HTTP/2.0 200 OK",
  "Content-Type: application/json; charset=utf-8",
  "X-Oauth-Scopes: gist, read:org, repo",
  "",
  JSON.stringify({ login: "dev", name: "Dev Eloper", email: "dev@ibm.com" }),
].join("\r\n")

function ghHost(extra: Record<string, ReturnType<typeof ok>> = {}) {
  return new FakeHost({
    platform: "linux",
    path: { gh: GH },
    files: { [HOSTS]: SIGNED_IN },
    commands: {
      [`${GH} api --hostname github.ibm.com --include user`]: ok(USER_RESPONSE),
      [`${GH} auth setup-git --hostname github.ibm.com`]: ok(""),
      ...extra,
    },
  })
}

describe("gh output", () => {
  it("reads the one-time code and the page from gh's non-interactive sign-in", () => {
    expect(
      parseSignInLine("! First copy your one-time code: AB12-CD34"),
    ).toEqual({ code: "AB12-CD34" })
    expect(
      parseSignInLine(
        "Open this URL to continue in your web browser: https://github.ibm.com/login/device",
      ),
    ).toEqual({ url: "https://github.ibm.com/login/device" })
    expect(parseSignInLine("✓ Authentication complete.")).toBeUndefined()
  })

  it("reads the account and scopes from `gh api --include user`", () => {
    expect(parseApiResponse(USER_RESPONSE)).toEqual({
      login: "dev",
      name: "Dev Eloper",
      email: "dev@ibm.com",
      scopes: ["gist", "read:org", "repo"],
    })
    expect(parseApiResponse("not a response")).toBeNull()
  })
})

describe("GitHub account check", () => {
  it("returns the account, quietly (no name or email in the setup log)", async () => {
    const host = ghHost()
    const runQuiet = vi.spyOn(host, "run")
    expect(await checkGitHubAccount(host, GH)).toEqual({
      kind: "ok",
      account: { login: "dev", name: "Dev Eloper", email: "dev@ibm.com" },
      scopes: ["gist", "read:org", "repo"],
    })
    expect(runQuiet.mock.calls[0]?.[2]).toMatchObject({ quiet: true })
  })

  it("tells a rejected token from an unreachable host", async () => {
    const key = `${GH} api --hostname github.ibm.com --include user`
    const rejected = ghHost({
      [key]: fail("gh: Bad credentials (HTTP 401)"),
    })
    expect((await checkGitHubAccount(rejected, GH)).kind).toBe("invalid")
    const offline = ghHost({
      [key]: fail("error connecting to github.ibm.com"),
    })
    expect(await checkGitHubAccount(offline, GH)).toEqual({
      kind: "unreachable",
      detail:
        "Could not reach github.ibm.com (error connecting to github.ibm.com).",
    })
    const signedOut = ghHost({
      [key]: fail(
        "To get started with GitHub CLI, please run:  gh auth login",
        4,
      ),
    })
    expect((await checkGitHubAccount(signedOut, GH)).kind).toBe("signed-out")
  })
})

describe("GitHub sign-in", () => {
  const LOGIN = `${GH} auth login --hostname github.ibm.com --git-protocol https --web`

  it("shows the code, opens the page, copies the code and sets up Git", async () => {
    const host = ghHost()
    const clipboard: string[] = []
    const changes: Array<{ active: boolean; code?: string }> = []
    const signIn: GitHubSignIn = new GitHubSignIn({
      host,
      writeClipboard: (text) => clipboard.push(text),
      onChange: () =>
        changes.push({ active: signIn.active, code: signIn.pending?.code }),
    })
    host.onStart[LOGIN] = (p) => {
      p.line("! First copy your one-time code: AB12-CD34")
      p.line(
        "Open this URL to continue in your web browser: https://github.ibm.com/login/device",
      )
      setTimeout(() => {
        p.line("✓ Authentication complete.")
        p.exit(0)
      }, 5)
    }
    const first = signIn.run()
    // A second caller joins the same sign-in.
    expect(signIn.run()).toBe(first)
    await first
    expect(host.starts).toEqual([LOGIN])
    expect(host.opened).toEqual(["https://github.ibm.com/login/device"])
    expect(clipboard).toEqual(["AB12-CD34"])
    expect(host.runs).toContain(
      `${GH} auth setup-git --hostname github.ibm.com`,
    )
    expect(changes).toEqual([
      { active: true, code: undefined },
      { active: true, code: "AB12-CD34" },
      { active: false, code: undefined },
    ])
    expect(signIn.active).toBe(false)
  })

  it("reports gh's last line when the sign-in fails", async () => {
    const host = ghHost()
    host.onStart[LOGIN] = (p) => {
      p.line("error: the device code expired")
      p.exit(1)
    }
    const signIn = new GitHubSignIn({ host, onChange: () => {} })
    await expect(signIn.run()).rejects.toThrow(
      "Signing in to github.ibm.com did not finish: error: the device code expired",
    )
    expect(host.runs).not.toContain(
      `${GH} auth setup-git --hostname github.ibm.com`,
    )
  })

  it("can be cancelled", async () => {
    const host = ghHost()
    host.onStart[LOGIN] = (p) =>
      p.line("! First copy your one-time code: AB12-CD34")
    const signIn = new GitHubSignIn({ host, onChange: () => {} })
    const running = signIn.run()
    await new Promise((r) => setTimeout(r, 5))
    signIn.cancel()
    await expect(running).resolves.toBeUndefined()
    expect(signIn.active).toBe(false)
  })

  it("needs gh", async () => {
    const host = new FakeHost({ platform: "linux" })
    const signIn = new GitHubSignIn({ host, onChange: () => {} })
    await expect(signIn.run()).rejects.toThrow(/not installed/)
  })
})

describe("Artifactory token check", () => {
  const respond = (status: number) =>
    vi.fn(
      async () => new Response(status === 200 ? "<repomd/>" : "", { status }),
    )

  it("accepts a token Artifactory accepts", async () => {
    const fetchFn = respond(200)
    expect(await checkArtifactoryToken("tok", { fetch: fetchFn })).toEqual({
      kind: "ok",
    })
    expect(fetchFn).toHaveBeenCalledWith(
      ARTIFACTORY_CHECK_URL,
      expect.objectContaining({
        headers: { Authorization: "Bearer tok" },
      }),
    )
  })

  it("tells a rejected token from an unreachable Artifactory", async () => {
    expect(await checkArtifactoryToken("tok", { fetch: respond(401) })).toEqual(
      {
        kind: "invalid",
        status: 401,
      },
    )
    expect(await checkArtifactoryToken("tok", { fetch: respond(503) })).toEqual(
      {
        kind: "unknown",
        detail: "Artifactory answered HTTP 503.",
      },
    )
    const offline = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: new Error("ENOTFOUND") })
    })
    expect(await checkArtifactoryToken("tok", { fetch: offline })).toEqual({
      kind: "unknown",
      detail: "Could not reach Artifactory (ENOTFOUND).",
    })
  })

  it("logs the whole response of a refusal, never the token", async () => {
    const token = jwt({ jti: "id-1", exp: 1_900_000_000, iss: "jfrt@01abc" })
    const body = JSON.stringify({
      errors: [{ status: 401, message: "Token failed verification: expired" }],
    })
    const log: string[] = []
    const fetchFn = vi.fn(
      async () =>
        new Response(body, {
          status: 401,
          statusText: "Unauthorized",
          headers: {
            "www-authenticate": 'Bearer realm="artifactory"',
            "x-artifactory-node-id": "eu-node-7",
            "set-cookie": "SESSION=secret",
          },
        }),
    )
    await checkArtifactoryToken(token, {
      fetch: fetchFn,
      log: (e) => log.push(e),
    })
    expect(log).toHaveLength(1)
    const [entry] = log as [string]
    expect(entry).toContain(`GET ${ARTIFACTORY_CHECK_URL}`)
    expect(entry).toContain("an access token (issuer jfrt@01abc, expires 2030-")
    expect(entry).toContain("HTTP 401 Unauthorized")
    expect(entry).toContain('www-authenticate: Bearer realm="artifactory"')
    expect(entry).toContain("x-artifactory-node-id: eu-node-7")
    expect(entry).toContain("set-cookie: (not logged)")
    expect(entry).toContain(body)
    expect(entry).not.toContain(token)
    expect(entry).not.toContain("SESSION=secret")
  })

  it("logs why a request got no response", async () => {
    const log: string[] = []
    const cause = Object.assign(
      new Error("getaddrinfo ENOTFOUND eu.artifactory.swg-devops.com"),
      { code: "ENOTFOUND" },
    )
    const offline = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause })
    })
    await checkArtifactoryToken("a".repeat(64), {
      fetch: offline,
      log: (e) => log.push(e),
    })
    expect(log).toEqual([
      `artifactory: GET ${ARTIFACTORY_CHECK_URL} with a reference token (64 characters) failed: TypeError: fetch failed <- Error: getaddrinfo ENOTFOUND eu.artifactory.swg-devops.com (ENOTFOUND)`,
    ])
  })
})

describe("LiteLLM key check", () => {
  it("accepts a key LiteLLM accepts and reads its expiry when LiteLLM tells", async () => {
    const lite = new FakeLiteLlm()
    lite.keys.set("sk-a", { expires: "2027-01-31T12:00:00+00:00" })
    const opts = { fetch: lite.fetch.bind(lite) as unknown as typeof fetch }
    expect(await checkLiteLlmKey("sk-a", opts)).toEqual({
      kind: "ok",
      expiresAt: "2027-01-31T12:00:00.000Z",
    })
    lite.noKeyInfo = true // keys limited to model calls
    expect(await checkLiteLlmKey("sk-a", opts)).toEqual({ kind: "ok" })
  })

  it("tells a rejected key from an unreachable LiteLLM, and never logs the key", async () => {
    const log: string[] = []
    const answer = (status: number) =>
      vi.fn(async () => new Response("{}", { status }))
    expect(
      await checkLiteLlmKey("sk-secret", {
        fetch: answer(401),
        log: (e) => log.push(e),
      }),
    ).toEqual({ kind: "invalid", status: 401 })
    expect(await checkLiteLlmKey("sk-secret", { fetch: answer(502) })).toEqual({
      kind: "unknown",
      detail: "LiteLLM answered HTTP 502.",
    })
    expect(log.join("\n")).toContain("HTTP 401")
    expect(log.join("\n")).not.toContain("sk-secret")
  })
})

describe("credential service", () => {
  const USER = "dev@ibm.com"
  const DAY = 24 * 60 * 60
  const BASIC = `Basic ${Buffer.from("dev:gho_x").toString("base64")}`

  function service() {
    const host = ghHost()
    const world = sidecarWorld()
    const envs = new FakeEnvironments()
    const changes: CredentialsStatus[] = []
    const signIn = new GitHubSignIn({ host, onChange: () => {} })
    const lite = new FakeLiteLlm()
    const creds = new CredentialService({
      host,
      secrets: world.store,
      signIn,
      tokens: world.tokens,
      sidecars: world.sidecars,
      litellm: world.litellm,
      environments: () => envs,
      binDir: BIN_DIR,
      fetch: ((url: string | URL | Request, init?: RequestInit) =>
        String(url).startsWith(LITELLM_API_URL)
          ? lite.fetch(String(url), init)
          : world.art.fetch(url as string, init)) as typeof fetch,
      onChange: (s) => changes.push(s),
      now: () => world.art.clock.s * 1000,
    })
    envs.onUp = async (id) => {
      await creds.upCredentials(id)
    }
    return { host, creds, changes, envs, lite, ...world }
  }

  function config(store: FakeStore, id: string): ProxyConfig {
    return JSON.parse(store.values.get(proxySecret(id)) ?? "{}") as ProxyConfig
  }

  it("shows the GitHub account and that Artifactory is not set up", async () => {
    const { creds } = service()
    const status = await creds.get()
    expect(status.github).toMatchObject({
      host: "github.ibm.com",
      state: "ok",
      detail: "Signed in as dev (Dev Eloper).",
      account: { login: "dev", name: "Dev Eloper", email: "dev@ibm.com" },
      scopes: ["gist", "read:org", "repo"],
    })
    expect(status.artifactory).toMatchObject({
      url: "https://eu-blue.artifactory.swg-devops.com/",
      state: "missing",
      detail: "Not signed in.",
    })
  })

  it("gives an up the sidecar's configuration, the CA, the placeholders and the marker last", async () => {
    const { creds, store } = service()
    expect(await creds.upCredentials("my-ws")).toEqual({
      secrets: [
        "SH_CA,type=mount,target=EXTRA_CA_CERTS",
        "SH_PLACEHOLDER_GITHUB,type=mount,target=GITHUB_IBM_COM_TOKEN",
        "SH_MANAGED,type=mount,target=CREDENTIALS_MANAGED",
      ],
      credentialProxy: "SH_PROXY_WS_MY_WS",
      env: [
        "ANTHROPIC_BASE_URL=https://ete-litellm.ai-models.vpc-int.res.ibm.com",
        `ANTHROPIC_AUTH_TOKEN=${LITELLM_PLACEHOLDER}`,
      ],
    })
    expect(store.values.get("SH_PLACEHOLDER_GITHUB")).toBe(GITHUB_PLACEHOLDER)
    expect(store.values.get("SH_CA")).toContain("BEGIN CERTIFICATE")
    const cfg = config(store, "my-ws")
    expect(cfg.network).toBeUndefined() // Devsy's own network
    expect(cfg.hostname).toBe("my-ws.silicon-harbor.ibm.com")
    expect(cfg.ca).toBe(store.values.get("SH_CA"))
    expect(cfg.hosts.map((h) => [h.name, h.credential])).toEqual([
      ["github.ibm.com", "SH_GITHUB_AUTH"],
      ["eu.artifactory.swg-devops.com", "SH_ARTIFACTORY_WS_MY_WS"],
      ["na.artifactory.swg-devops.com", "SH_ARTIFACTORY_WS_MY_WS"],
      ["ete-litellm.ai-models.vpc-int.res.ibm.com", "SH_LITELLM_AUTH"],
    ])
    // No LiteLLM key: the sidecar sends the placeholder, which LiteLLM rejects.
    expect(store.values.get("SH_LITELLM_AUTH")).toBe(
      `Bearer ${LITELLM_PLACEHOLDER}`,
    )
    expect(cfg.hosts[1]?.placeholder).toBe(ARTIFACTORY_PLACEHOLDER)
    // gh's token as Basic with the login; Artifactory not set up: its placeholder.
    expect(store.values.get("SH_GITHUB_AUTH")).toBe(BASIC)
    expect(store.values.get("SH_ARTIFACTORY_WS_MY_WS")).toBe(
      `Bearer ${ARTIFACTORY_PLACEHOLDER}`,
    )
    // No real token is mounted.
    expect(store.values.has("SH_GITHUB_IBM_COM_TOKEN")).toBe(false)
  })

  it("sets Artifactory up and delivers to running environments with a sidecar", async () => {
    const { creds, art, store, envs, control } = service()
    envs.runningIds = ["ws-a", "old"]
    control.statuses.set("old", "missing") // started before the sidecar
    const status = await creds.saveArtifactory({
      user: ` ${USER} `,
      token: ` ${art.identity}\n`,
    })
    expect(status.artifactory).toMatchObject({
      state: "ok",
      detail: `Signed in as ${USER}.`,
      user: USER,
      parentExpiresAt: new Date((art.clock.s + 90 * DAY) * 1000).toISOString(),
    })
    expect(envs.ups).toEqual(["ws-a"]) // not "old": it would be re-created
    expect(store.values.get("SH_ARTIFACTORY_WS_WS_A")).toMatch(/^Bearer ey/)
    expect((await creds.upCredentials("ws-a")).secrets).toEqual([
      "SH_CA,type=mount,target=EXTRA_CA_CERTS",
      "SH_PLACEHOLDER_GITHUB,type=mount,target=GITHUB_IBM_COM_TOKEN",
      "SH_PLACEHOLDER_ARTIFACTORY,type=mount,target=ARTIFACTORY_TOKEN",
      "SH_IBM_USER,type=mount,target=IBM_USER",
      "SH_MANAGED,type=mount,target=CREDENTIALS_MANAGED",
    ])
    expect(store.values.get("SH_PLACEHOLDER_ARTIFACTORY")).toBe(
      ARTIFACTORY_PLACEHOLDER,
    )
  })

  it("renews each environment's token at half-life and syncs it, nothing more", async () => {
    const { creds, art, envs, control, store, sidecars } = service()
    await creds.saveArtifactory({ user: USER, token: art.identity })
    envs.runningIds = ["ws-a", "ws-b"]
    await creds.upCredentials("ws-a")
    await creds.upCredentials("ws-b")
    control.syncs.length = 0
    await creds.tick()
    expect(control.syncs).toEqual([]) // just started: they have their tokens
    const before = store.values.get("SH_ARTIFACTORY_WS_WS_A")
    art.clock.s += 16 * 60
    await creds.tick()
    expect(store.values.get("SH_ARTIFACTORY_WS_WS_A")).not.toBe(before)
    expect(control.syncs).toEqual([
      "ws-a SH_PROXY_WS_WS_A",
      "ws-b SH_PROXY_WS_WS_B",
    ])
    expect(envs.ups).toEqual([])
    expect(sidecars.state("ws-a")).toMatchObject({
      status: "running",
      tokenExpiresAt: new Date((art.clock.s + 30 * 60) * 1000).toISOString(),
    })
  })

  it("gives a sidecar that restarted its tokens again", async () => {
    const { creds, envs, control, sidecars } = service()
    envs.runningIds = ["ws"]
    await creds.upCredentials("ws")
    control.statuses.set("ws", "waiting")
    await creds.tick()
    expect(control.syncs).toEqual(["ws SH_PROXY_WS_WS"])
    expect(sidecars.state("ws")?.status).toBe("running")
  })

  it("syncs gh's new token, and its placeholder after a sign-out", async () => {
    const { creds, envs, control, gh, store } = service()
    envs.runningIds = ["ws"]
    await creds.upCredentials("ws")
    gh.token = "gho_new"
    await creds.tick()
    expect(store.values.get("SH_GITHUB_AUTH")).toBe(
      `Basic ${Buffer.from("dev:gho_new").toString("base64")}`,
    )
    expect(control.syncs).toHaveLength(1)
    gh.token = undefined
    await creds.tick()
    expect(store.values.get("SH_GITHUB_AUTH")).toBe(
      `Bearer ${GITHUB_PLACEHOLDER}`,
    )
    expect(control.syncs).toHaveLength(2)
    expect(envs.ups).toEqual([])
  })

  it("needs a quiet up when a configuration changes, e.g. a new host certificate", async () => {
    const { creds, art, envs, control } = service()
    envs.runningIds = ["ws"]
    await creds.upCredentials("ws")
    art.clock.s += 61 * DAY // the 90-day host certificate is renewed at 30 days left
    await creds.tick()
    expect(envs.ups).toEqual(["ws"])
    expect(control.syncs).toEqual([])
  })

  it("retries a quiet up while the environment is busy", async () => {
    const { creds, envs } = service()
    envs.runningIds = ["ws"]
    await creds.upCredentials("ws")
    envs.busyOnce.add("ws")
    await creds.signInChanged()
    await vi.waitFor(() => expect(envs.busyOnce.size).toBe(0))
    expect(envs.ups).toEqual([])
    await creds.tick()
    expect(envs.ups).toEqual(["ws"])
    await creds.tick()
    expect(envs.ups).toEqual(["ws"])
  })

  it("leaves environments started before the sidecar alone", async () => {
    const { creds, envs, control, store, sidecars } = service()
    envs.runningIds = ["old"]
    control.statuses.set("old", "missing")
    await creds.tick()
    expect(control.syncs).toEqual([])
    expect(envs.ups).toEqual([])
    expect(store.values.has(proxySecret("old"))).toBe(false)
    expect(sidecars.state("old")?.status).toBe("missing")
  })

  it("shows a failed renewal, keeps the sidecar's token, and clears it once one succeeds", async () => {
    const { creds, art, envs, store, control } = service()
    await creds.saveArtifactory({ user: USER, token: art.identity })
    envs.runningIds = ["ws"]
    await creds.upCredentials("ws")
    const before = store.values.get("SH_ARTIFACTORY_WS_WS")
    art.clock.s += 16 * 60
    art.down = true
    await creds.tick()
    expect(store.values.get("SH_ARTIFACTORY_WS_WS")).toBe(before)
    expect(control.syncs).toEqual([])
    let status = await creds.check()
    expect(status.artifactory.renewalError).toBe(
      "Could not reach Artifactory (fetch failed).",
    )
    art.down = false
    await creds.tick()
    status = await creds.check()
    expect(status.artifactory.renewalError).toBeUndefined()
    expect(control.syncs).toHaveLength(1)
  })

  it("forgets a deleted environment: revokes its tokens and drops its secrets", async () => {
    const { creds, art, store } = service()
    await creds.saveArtifactory({ user: USER, token: art.identity })
    await creds.upCredentials("gone")
    await creds.environmentDeleted("gone")
    expect(art.live("silicon-harbor:c0ffee000001:ws:gone")).toEqual([])
    expect(store.values.has("SH_ARTIFACTORY_WS_GONE")).toBe(false)
    expect(store.values.has(proxySecret("gone"))).toBe(false)
  })

  it("cleans up environments deleted elsewhere, once the list has loaded", async () => {
    const { creds, art, store, envs } = service()
    await creds.saveArtifactory({ user: USER, token: art.identity })
    await creds.upCredentials("gone")
    await creds.upCredentials("kept")
    await creds.tick()
    expect(store.values.has(proxySecret("gone"))).toBe(true) // list not loaded
    envs.knownIds = new Set(["kept"])
    await creds.tick()
    expect(store.values.has(proxySecret("gone"))).toBe(false)
    expect(store.values.has(proxySecret("kept"))).toBe(true)
  })

  it("removes Artifactory: revokes its tokens, the sidecars get the placeholder", async () => {
    const { creds, art, envs, store } = service()
    await creds.saveArtifactory({ user: USER, token: art.identity })
    envs.runningIds = ["ws"]
    await creds.upCredentials("ws")
    const status = await creds.removeArtifactory()
    expect(status.artifactory.state).toBe("missing")
    expect(art.tokens.every((t) => t.revoked)).toBe(true)
    expect(envs.ups).toEqual(["ws"])
    expect(store.values.get("SH_ARTIFACTORY_WS_WS")).toBe(
      `Bearer ${ARTIFACTORY_PLACEHOLDER}`,
    )
  })

  it("rejects an invalid w3id, a token with spaces, or no token when not set up", async () => {
    const { creds } = service()
    await expect(
      creds.saveArtifactory({ user: "dev", token: "tok" }),
    ).rejects.toThrow(/w3id/)
    await expect(
      creds.saveArtifactory({ user: USER, token: "a b" }),
    ).rejects.toThrow(/spaces/)
    await expect(
      creds.saveArtifactory({ user: USER, token: "" }),
    ).rejects.toThrow(/Paste the identity token/)
  })

  it("reports an identity token Artifactory rejects", async () => {
    const { creds } = service()
    await expect(
      creds.saveArtifactory({ user: USER, token: "wrong" }),
    ).rejects.toThrow("Artifactory rejected the token (HTTP 401).")
  })

  it("fails an up clearly when the secret store is broken", async () => {
    const { creds, store } = service()
    store.listSecrets = async () => {
      throw new Error("keyring unavailable")
    }
    await expect(creds.upCredentials("ws")).rejects.toThrow(
      "Could not prepare the credentials: keyring unavailable",
    )
  })

  it("saves a LiteLLM key LiteLLM accepts and syncs it to running sidecars", async () => {
    const { creds, lite, envs, control, store } = service()
    lite.keys.set("sk-good", { expires: "2027-03-01T00:00:00Z" })
    envs.runningIds = ["ws"]
    await creds.upCredentials("ws")
    const status = await creds.saveClaudeCode({ key: " sk-good\n" })
    expect(status.claudeCode).toMatchObject({
      url: "https://ete-litellm.ai-models.vpc-int.res.ibm.com/ui/api-keys/?create=true",
      state: "ok",
      detail: "Your key works.",
      expiresAt: "2027-03-01T00:00:00.000Z",
    })
    expect(store.values.get("SH_LITELLM_AUTH")).toBe("Bearer sk-good")
    // Only the value changed: a sync, no new container configuration.
    expect(control.syncs).toEqual(["ws SH_PROXY_WS_WS"])
    expect(envs.ups).toEqual([])
    // The mounts and variables don't depend on the key.
    expect((await creds.upCredentials("ws")).env).toEqual(CLAUDE_CODE_ENV)
  })

  it("rejects a key LiteLLM rejects, a key with spaces, or none, and keeps nothing", async () => {
    const { creds, store } = service()
    await expect(creds.saveClaudeCode({ key: "sk-revoked" })).rejects.toThrow(
      "LiteLLM does not accept this key (HTTP 401). Copy it again, or create a new one.",
    )
    await expect(creds.saveClaudeCode({ key: "sk a" })).rejects.toThrow(
      "The key contains spaces.",
    )
    await expect(creds.saveClaudeCode({ key: "  " })).rejects.toThrow(
      "Paste the key you created on the LiteLLM page.",
    )
    expect(store.values.get("SH_LITELLM_AUTH")).toBeUndefined()
  })

  it("keeps a key it could not check outside the IBM network, and says so", async () => {
    const { creds, lite, store } = service()
    lite.offline = true
    const status = await creds.saveClaudeCode({ key: "sk-good" })
    expect(status.claudeCode).toMatchObject({
      state: "unknown",
      detail:
        "Could not reach LiteLLM (ETIMEDOUT). It is only reachable in the IBM network.",
    })
    expect(store.values.get("SH_LITELLM_AUTH")).toBe("Bearer sk-good")
  })

  it("checks the key with the other credentials; a revoked one needs a new key", async () => {
    const { creds, lite } = service()
    expect((await creds.check()).claudeCode).toMatchObject({
      state: "missing",
      detail: "No key.",
    })
    expect(lite.requests).toEqual([]) // nothing to ask without a key
    lite.keys.set("sk-good", { expires: null })
    await creds.saveClaudeCode({ key: "sk-good" })
    expect((await creds.check()).claudeCode).toEqual(
      expect.not.objectContaining({ expiresAt: expect.anything() }),
    )
    lite.keys.delete("sk-good")
    expect((await creds.check()).claudeCode).toMatchObject({
      state: "invalid",
      detail:
        "LiteLLM no longer accepts your key (HTTP 401). Create a new one.",
    })
  })

  it("removes the key: the sidecars send the placeholder again", async () => {
    const { creds, lite, envs, control, store } = service()
    lite.keys.set("sk-good", { expires: null })
    envs.runningIds = ["ws"]
    await creds.upCredentials("ws")
    await creds.saveClaudeCode({ key: "sk-good" })
    const status = await creds.removeClaudeCode()
    expect(status.claudeCode).toMatchObject({ state: "missing" })
    expect(store.values.get("SH_LITELLM_AUTH")).toBe(
      `Bearer ${LITELLM_PLACEHOLDER}`,
    )
    expect(control.syncs).toHaveLength(2)
  })

  it("shows a signed-out GitHub CLI without asking github.ibm.com", async () => {
    const { creds, host } = service()
    delete host.files[HOSTS]
    const status = await creds.check()
    expect(status.github).toMatchObject({
      state: "signed-out",
      detail: "Not signed in.",
    })
    expect(host.runs.some((r) => r.includes("api"))).toBe(false)
  })
})

describe("IBM Cloud (docker-credential-icr)", () => {
  const CHECK = `${ICR} check`
  const GET = `${ICR} get --show`
  const signedIn = (p: FakeProcess) => {
    p.line(icrAccount({ Email: "dev@ibm.com", Name: "Dev" }), "stdout")
    p.exit(0)
  }
  const signInNeeded = (p: FakeProcess) => {
    p.line("Not signed in: 'get' opens the IBM Cloud login.")
    p.exit(3)
  }

  it("reads the account from check's answer", () => {
    expect(
      parseAccount(icrAccount({ Email: "dev@ibm.com", Name: "Dev" })),
    ).toEqual({
      email: "dev@ibm.com",
      name: "Dev",
    })
    expect(parseAccount(icrAccount({}))).toEqual({})
    expect(parseAccount("not json")).toBeNull()
  })

  it("checks with `check`, icr.io on stdin", async () => {
    const host = ghHost()
    let input: string | undefined
    host.onStart[CHECK] = (p) => {
      input = p.input
      signedIn(p)
    }
    expect(await icrCheck(host, ICR)).toEqual({
      kind: "ok",
      email: "dev@ibm.com",
      name: "Dev",
    })
    expect(input).toBe(`${ICR_REGISTRY}\n`)
    host.onStart[CHECK] = signInNeeded
    expect(await icrCheck(host, ICR)).toEqual({ kind: "signed-out" })
    host.onStart[CHECK] = (p) => {
      p.line("Failed to refresh token: dns error")
      p.exit(1)
    }
    expect(await icrCheck(host, ICR)).toEqual({
      kind: "failed",
      detail:
        "docker-credential-icr failed: Failed to refresh token: dns error",
    })
    host.onStart[CHECK] = (p) => {
      p.line("error: unrecognized subcommand 'check'")
      p.exit(2)
    }
    expect(await icrCheck(host, ICR)).toEqual({ kind: "outdated" })
  })

  it("signs in with `get`, never reading its answer, and can be cancelled", async () => {
    const host = ghHost()
    host.onStart[GET] = (p) => {
      p.line(
        '{"ServerURL":"icr.io","Username":"iambearer","Secret":"tok"}',
        "stdout",
      )
      p.exit(0)
    }
    expect(await icrGet(host, ICR).done).toEqual({ kind: "ok" })
    host.onStart[GET] = (p) => {
      p.line("OAuth flow failed: access denied")
      p.exit(1)
    }
    expect(await icrGet(host, ICR).done).toEqual({
      kind: "failed",
      detail: "docker-credential-icr failed: OAuth flow failed: access denied",
    })
    host.onStart[GET] = () => {}
    const run = icrGet(host, ICR)
    run.cancel()
    expect(await run.done).toEqual({ kind: "cancelled" })
  })

  function withHelper(drivers: Record<string, (p: FakeProcess) => void>) {
    const host = ghHost()
    host.files[ICR] = ""
    for (const [command, driver] of Object.entries(drivers))
      host.onStart[command === "get" ? GET : `${ICR} ${command}`] = driver
    const changes: CredentialsStatus[] = []
    const creds = new CredentialService({
      host,
      secrets: new FakeStore(),
      tokens: tokensFor(new FakeStore(), new FakeArtifactory()).tokens,
      sidecars: sidecarWorld().sidecars,
      litellm: new LiteLlmKey(new FakeStore()),
      signIn: new GitHubSignIn({ host, onChange: () => {} }),
      binDir: BIN_DIR,
      fetch: vi.fn(async () => new Response("", { status: 200 })),
      onChange: (s) => changes.push(s),
    })
    return { host, creds, changes }
  }

  it("checks with the other credentials, without waiting for it", async () => {
    const { creds, changes } = withHelper({
      check: (p) => setTimeout(() => signedIn(p), 20),
    })
    const first = await creds.check()
    expect(first.ibmCloud.state).toBe("unknown")
    await vi.waitFor(() =>
      expect(changes.at(-1)?.ibmCloud).toMatchObject({
        state: "ok",
        detail: "Signed in as dev@ibm.com.",
        account: { email: "dev@ibm.com", name: "Dev" },
      }),
    )
  })

  it("never runs `get` on a check: only the user's sign-in does", async () => {
    let signedInNow = false
    const { host, creds, changes } = withHelper({
      check: (p) => (signedInNow ? signedIn(p) : signInNeeded(p)),
      get: (p) => {
        signedInNow = true
        p.exit(0)
      },
    })
    await creds.check()
    await vi.waitFor(() =>
      expect(changes.at(-1)?.ibmCloud).toMatchObject({
        state: "signed-out",
        detail: "Not signed in.",
      }),
    )
    expect(host.starts).toEqual([CHECK])

    await creds.signInIbmCloud()
    expect(changes.some((c) => c.ibmCloud.signingIn)).toBe(true)
    expect(changes.at(-1)?.ibmCloud).toMatchObject({
      state: "ok",
      detail: "Signed in as dev@ibm.com.",
    })
    expect(changes.at(-1)?.ibmCloud.signingIn).toBeUndefined()
    expect(host.starts).toEqual([CHECK, GET, CHECK])
  })

  it("signs in after a check still running, and not when that one is fine", async () => {
    const { host, creds } = withHelper({
      check: (p) => setTimeout(() => signedIn(p), 20),
    })
    void creds.check()
    await creds.signInIbmCloud()
    expect(host.starts).toEqual([CHECK])
    expect(creds.current().ibmCloud.state).toBe("ok")
  })

  it("stops waiting for the login in the browser when cancelled", async () => {
    const { creds, changes } = withHelper({
      get: () => {},
      check: signInNeeded,
    })
    const signIn = creds.signInIbmCloud()
    await vi.waitFor(() =>
      expect(changes.at(-1)?.ibmCloud.signingIn).toBe(true),
    )
    creds.cancelIbmCloudSignIn()
    await signIn
    expect(changes.at(-1)?.ibmCloud).toMatchObject({
      state: "signed-out",
      detail: "Not signed in: the sign-in was cancelled.",
    })
    expect(changes.at(-1)?.ibmCloud.signingIn).toBeUndefined()
  })

  it("shows a login that a container image download waits for, and opens it", async () => {
    let waiting = true
    const { host, creds, changes } = withHelper({
      check: (p) => {
        if (waiting) {
          p.line("An IBM Cloud sign-in is waiting in your browser")
          p.exit(4)
        } else signedIn(p)
      },
      get: (p) => {
        waiting = false
        p.exit(0)
      },
    })
    await creds.check()
    await vi.waitFor(() =>
      expect(changes.at(-1)?.ibmCloud).toMatchObject({
        state: "waiting",
        detail: "A sign-in to IBM Cloud is waiting in your browser.",
      }),
    )
    await creds.signInIbmCloud()
    expect(changes.at(-1)?.ibmCloud.state).toBe("ok")
    expect(host.starts).toEqual([CHECK, GET, CHECK])
  })

  it("asks for an update of a helper without `check`", async () => {
    const { creds, changes } = withHelper({
      check: (p) => {
        p.line("error: unrecognized subcommand 'check'")
        p.exit(2)
      },
    })
    await creds.check()
    await vi.waitFor(() =>
      expect(changes.at(-1)?.ibmCloud).toMatchObject({
        state: "outdated",
        detail:
          "The IBM Cloud sign-in helper needs an update. Update it under This computer.",
      }),
    )
  })

  it("points to This computer when the helper is missing", async () => {
    const host = ghHost()
    const changes: CredentialsStatus[] = []
    const creds = new CredentialService({
      host,
      secrets: new FakeStore(),
      tokens: tokensFor(new FakeStore(), new FakeArtifactory()).tokens,
      sidecars: sidecarWorld().sidecars,
      litellm: new LiteLlmKey(new FakeStore()),
      signIn: new GitHubSignIn({ host, onChange: () => {} }),
      binDir: BIN_DIR,
      onChange: (s) => changes.push(s),
    })
    await creds.check()
    await vi.waitFor(() =>
      expect(changes.at(-1)?.ibmCloud.state).toBe("no-helper"),
    )
    expect(host.starts).toEqual([])
  })
})

describe("credential freshness", () => {
  it("checks again when the last check is over 10 minutes old", async () => {
    const host = ghHost()
    const clock = { now: Date.parse("2026-11-20T12:00:00Z") }
    const creds = new CredentialService({
      host,
      secrets: new FakeStore(),
      tokens: tokensFor(new FakeStore(), new FakeArtifactory()).tokens,
      sidecars: sidecarWorld().sidecars,
      litellm: new LiteLlmKey(new FakeStore()),
      signIn: new GitHubSignIn({ host, onChange: () => {} }),
      binDir: BIN_DIR,
      fetch: vi.fn(async () => new Response("", { status: 200 })),
      onChange: () => {},
      now: () => clock.now,
    })
    const apiCalls = () => host.runs.filter((r) => r.includes(" api ")).length
    await creds.get()
    expect(apiCalls()).toBe(1)
    clock.now += 9 * 60_000
    await creds.get()
    expect(apiCalls()).toBe(1)
    clock.now += 2 * 60_000
    const status = await creds.get()
    expect(apiCalls()).toBe(2)
    expect(status.github.checkedAt).toBe("2026-11-20T12:11:00.000Z")
  })
})
