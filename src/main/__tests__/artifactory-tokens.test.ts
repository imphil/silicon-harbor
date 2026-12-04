// @vitest-environment node
import { describe, expect, it } from "vitest"
import {
  ARTIFACTORY_API_URL,
  ArtifactoryApi,
  description,
  needsRenewal,
  PARENT_LIFETIME_S,
  SECRET,
  tokenInfo,
  workspaceSecret,
} from "../credentials/artifactory-tokens"
import { ARTIFACTORY_PLACEHOLDER } from "../credentials/placeholders"
import { FakeArtifactory, FakeStore, jwt, tokensFor } from "./fake-artifactory"

const DAY = 24 * 60 * 60
const USER = "dev@ibm.com"
const COMPUTER = "c0ffee000001"
/** 30 minutes, the default. */
const LIFETIME = 30 * 60

async function setUp() {
  const art = new FakeArtifactory()
  const store = new FakeStore()
  const { tokens, log } = tokensFor(store, art)
  await tokens.setup(art.identity, USER)
  return { art, store, tokens, log }
}

describe("tokens", () => {
  it("reads id and expiry from a JWT, nothing from an identity token", () => {
    expect(tokenInfo(jwt({ jti: "a1", exp: 100 }))).toEqual({
      id: "a1",
      expiresAt: 100,
    })
    expect(tokenInfo("cmVmdGtuOjAxOjE3ODk")).toBeUndefined()
    expect(tokenInfo("a.b.c")).toBeUndefined()
  })

  it("renews an identity token at once, and a JWT when it is close to expiry", () => {
    expect(needsRenewal(undefined, 10, 0)).toBe(true)
    expect(needsRenewal("cmVmdGtuOjAx", 10, 0)).toBe(true)
    expect(needsRenewal(jwt({ jti: "a", exp: 100 }), 10, 85)).toBe(false)
    expect(needsRenewal(jwt({ jti: "a", exp: 100 }), 10, 95)).toBe(true)
  })
})

describe("ArtifactoryTokens", () => {
  it("sets up: a parent token from the identity token, nothing for environments yet", async () => {
    const { art, store, tokens } = await setUp()
    const [parent] = art.live(description(COMPUTER, "parent"))
    expect(parent?.exp).toBe(art.clock.s + PARENT_LIFETIME_S)
    expect(store.values.get(SECRET.parent)).toBe(parent?.jwt)
    expect(store.values.get(SECRET.user)).toBe(USER)
    expect([...store.values.keys()].sort()).toEqual(
      [SECRET.parent, SECRET.user].sort(),
    )
    expect(await tokens.state()).toEqual({
      configured: true,
      user: USER,
      parentExpiresAt: parent?.exp,
    })
  })

  it("gives each environment its own token, as a Bearer header", async () => {
    const { art, store, tokens } = await setUp()
    const a = await tokens.workspaceToken("ws-a", { lifetimeS: LIFETIME })
    const b = await tokens.workspaceToken("ws-b", { lifetimeS: LIFETIME })
    const [tokenA] = art.live(description(COMPUTER, { workspace: "ws-a" }))
    const [tokenB] = art.live(description(COMPUTER, { workspace: "ws-b" }))
    expect(a).toEqual({
      header: `Bearer ${tokenA?.jwt}`,
      changed: true,
      expiresAt: art.clock.s + LIFETIME,
    })
    expect(b.header).toBe(`Bearer ${tokenB?.jwt}`)
    expect(store.values.get(workspaceSecret("ws-a"))).toBe(a.header)
    expect(workspaceSecret("ws-a")).toBe("SH_ARTIFACTORY_WS_WS_A")
    expect(await tokens.workspacesWithTokens()).toEqual(["ws-a", "ws-b"])
  })

  it("keeps a token until half its lifetime, then makes a new one and leaves the old valid", async () => {
    const { art, tokens } = await setUp()
    const first = await tokens.workspaceToken("ws", { lifetimeS: LIFETIME })
    art.calls.length = 0
    art.clock.s += 14 * 60
    expect(await tokens.workspaceToken("ws", { lifetimeS: LIFETIME })).toEqual({
      header: first.header,
      changed: false,
      expiresAt: first.expiresAt,
    })
    expect(art.calls).toEqual([])
    art.clock.s += 2 * 60
    const second = await tokens.workspaceToken("ws", { lifetimeS: LIFETIME })
    expect(second.changed).toBe(true)
    expect(second.header).not.toBe(first.header)
    // Requests in flight with the old one still work; it expires by itself.
    expect(art.valid(first.header?.replace("Bearer ", "") ?? "")).toBe(true)
  })

  it("renews on request, and replaces a placeholder at once", async () => {
    const { art, store, tokens } = await setUp()
    const first = await tokens.workspaceToken("ws", { lifetimeS: LIFETIME })
    const forced = await tokens.workspaceToken("ws", {
      lifetimeS: LIFETIME,
      force: true,
    })
    expect(forced.changed).toBe(true)
    expect(forced.header).not.toBe(first.header)
    store.values.set(workspaceSecret("ws"), `Bearer ${ARTIFACTORY_PLACEHOLDER}`)
    expect(
      (await tokens.workspaceToken("ws", { lifetimeS: LIFETIME })).changed,
    ).toBe(true)
    expect(art.live(description(COMPUTER, { workspace: "ws" }))).toHaveLength(3)
  })

  it("has no token for environments while Artifactory is not set up", async () => {
    const art = new FakeArtifactory()
    const { tokens } = tokensFor(new FakeStore(), art)
    expect(await tokens.workspaceToken("ws", { lifetimeS: LIFETIME })).toEqual({
      changed: false,
    })
    expect(await tokens.renewParent()).toBe(false)
    expect(await tokens.state()).toEqual({ configured: false })
    expect(art.calls).toEqual([])
  })

  it("re-creates the parent 30 days before expiry and revokes the old parent", async () => {
    const { art, store, tokens } = await setUp()
    const parentDesc = description(COMPUTER, "parent")
    const oldParent = store.values.get(SECRET.parent) ?? ""
    art.clock.s += 59 * DAY
    expect(await tokens.renewParent()).toBe(false)
    art.clock.s += 2 * DAY
    expect(await tokens.renewParent()).toBe(true)
    const newParent = store.values.get(SECRET.parent) ?? ""
    expect(newParent).not.toBe(oldParent)
    expect(art.live(parentDesc).map((t) => t.jwt)).toEqual([newParent])
  })

  it("revokes a deleted environment's tokens and forgets them", async () => {
    const { art, store, tokens } = await setUp()
    await tokens.workspaceToken("gone", { lifetimeS: LIFETIME })
    await tokens.workspaceToken("gone", { lifetimeS: LIFETIME, force: true })
    await tokens.workspaceToken("kept", { lifetimeS: LIFETIME })
    await tokens.revokeWorkspace("gone")
    expect(art.live(description(COMPUTER, { workspace: "gone" }))).toEqual([])
    expect(art.live(description(COMPUTER, { workspace: "kept" }))).toHaveLength(
      1,
    )
    expect(store.values.has(workspaceSecret("gone"))).toBe(false)
    expect(store.values.has(workspaceSecret("kept"))).toBe(true)
  })

  it("leaves other computers' tokens alone", async () => {
    const art = new FakeArtifactory()
    const a = tokensFor(new FakeStore(), art, { computerId: "aaaaaaaaaaaa" })
    const b = tokensFor(new FakeStore(), art, { computerId: "bbbbbbbbbbbb" })
    await a.tokens.setup(art.identity, USER)
    await b.tokens.setup(art.identity, USER)
    await a.tokens.workspaceToken("ws", { lifetimeS: LIFETIME })
    await b.tokens.workspaceToken("ws", { lifetimeS: LIFETIME })
    art.clock.s += 61 * DAY
    await a.tokens.renewParent()
    expect(art.live(description("bbbbbbbbbbbb", "parent"))).toHaveLength(1)
    await a.tokens.revokeWorkspace("ws")
    expect(
      art.live(description("bbbbbbbbbbbb", { workspace: "ws" })),
    ).toHaveLength(1)
    await a.tokens.remove()
    expect(art.live(description("bbbbbbbbbbbb", "parent"))).toHaveLength(1)
    expect(art.live(description("aaaaaaaaaaaa", "parent"))).toHaveLength(0)
  })

  it("removes: revokes every token of this computer and forgets them", async () => {
    const { art, store, tokens } = await setUp()
    await tokens.workspaceToken("ws-a", { lifetimeS: LIFETIME })
    await tokens.workspaceToken("ws-b", { lifetimeS: LIFETIME })
    // The shared token of before the sidecar, too.
    await art.fetch(`${ARTIFACTORY_API_URL}/access/api/v1/tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${store.values.get(SECRET.parent)}` },
      body: JSON.stringify({
        description: description(COMPUTER, "shared"),
        expires_in: 7 * DAY,
      }),
    })
    store.values.set(SECRET.legacyToken, "old")
    await tokens.remove()
    expect(art.tokens.every((t) => t.revoked)).toBe(true)
    expect([...store.values.keys()]).toEqual([])
  })

  it("forgets the shared token of before the sidecar without revoking it", async () => {
    const { art, store, tokens } = await setUp()
    store.values.set(SECRET.legacyToken, "old")
    art.calls.length = 0
    await tokens.forgetLegacyToken()
    expect(store.values.has(SECRET.legacyToken)).toBe(false)
    expect(art.calls).toEqual([])
  })

  it("runs one renewal at a time", async () => {
    const { art, tokens } = await setUp()
    art.calls.length = 0
    const [a, b] = await Promise.all([
      tokens.workspaceToken("ws", { lifetimeS: LIFETIME }),
      tokens.workspaceToken("ws", { lifetimeS: LIFETIME }),
    ])
    expect([a.changed, b.changed]).toEqual([true, false])
    expect(art.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1)
  })

  it("reports a rejected identity token and keeps nothing", async () => {
    const art = new FakeArtifactory()
    const store = new FakeStore()
    const { tokens } = tokensFor(store, art)
    await expect(tokens.setup("wrong", USER)).rejects.toThrow(
      "Artifactory rejected the token (HTTP 401).",
    )
    expect(store.values.size).toBe(0)
  })
})

describe("Access API", () => {
  it("logs the whole response of a failed call, never the token", async () => {
    const log: string[] = []
    const body =
      '{"errors":[{"code":"UNAUTHORIZED","message":"Bad credentials"}]}'
    const api = new ArtifactoryApi({
      fetch: (async () =>
        new Response(body, {
          status: 401,
          headers: { "x-request-id": "req-42" },
        })) as typeof fetch,
      log: (entry) => log.push(entry),
    })
    const identity = "c".repeat(64)
    await expect(
      api.createToken(identity, { description: "d", expiresIn: 60 }),
    ).rejects.toThrow("Artifactory rejected the token (HTTP 401).")
    expect(log).toHaveLength(1)
    const [entry] = log as [string]
    expect(entry).toContain(
      `POST ${ARTIFACTORY_API_URL}/access/api/v1/tokens with a reference token (64 characters) failed: HTTP 401`,
    )
    expect(entry).toContain("x-request-id: req-42")
    expect(entry).toContain(body)
    expect(entry).not.toContain(identity)
    expect(ARTIFACTORY_API_URL).toBe("https://eu.artifactory.swg-devops.com")
  })
})
