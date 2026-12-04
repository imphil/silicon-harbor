import {
  ARTIFACTORY_API_URL,
  describeError,
  describeResponse,
  describeToken,
} from "./artifactory"
import type { ProviderStore } from "./provider"

export { ARTIFACTORY_API_URL }

/**
 * Artifactory tokens (docs/developer/credential-sidecar-plan.md): Silicon
 * Harbor keeps a long-lived parent token on this computer and creates a
 * short-lived token per environment with it. An environment never sees its
 * token: the credential sidecar next to it swaps the placeholder for it.
 *
 * Tokens are re-created, not refreshed, the way the containers' own renewal
 * service has done it: create the next token with the current one. That
 * service proves a normal user may do all of it (create with a token,
 * 90-day lifetime, list and revoke own tokens). The calls go to
 * ARTIFACTORY_API_URL (eu); na accepts the same tokens.
 */

const DAY = 24 * 60 * 60

export const PARENT_LIFETIME_S = 90 * DAY
/** Re-create the parent when fewer than this many seconds remain (the renewal service's rule). */
export const PARENT_RENEW_BEFORE_S = 30 * DAY
/**
 * An environment's token: short, so one that leaks is soon worthless;
 * renewed at half-life while the environment runs.
 */
export const WORKSPACE_LIFETIME_S = 30 * 60

/** Devsy secret names (prefixed: the OS keyring is shared with other Devsy installs). */
export const SECRET = {
  parent: "SH_ARTIFACTORY_PARENT",
  user: "SH_IBM_USER",
  /** Before the sidecar: one token for all environments, in /run/secrets. */
  legacyToken: "SH_ARTIFACTORY_TOKEN",
} as const

/** An environment's `Authorization` value for the sidecar (never mounted). */
export const WORKSPACE_SECRET_PREFIX = "SH_ARTIFACTORY_WS_"

/** Workspace ids are `[0-9a-z-]`: upper case with `_` for `-` is unambiguous. */
export function workspaceSecret(workspaceId: string): string {
  return `${WORKSPACE_SECRET_PREFIX}${workspaceId.toUpperCase().replace(/-/g, "_")}`
}

// ---------------------------------------------------------------------------
// Tokens

export interface TokenInfo {
  /** The token id Artifactory revokes by (JWT `jti`). */
  id: string
  /** Seconds since 1970 (JWT `exp`); undefined = never expires. */
  expiresAt?: number
}

/**
 * Id and expiry from an access token (a JWT). Undefined for a reference or
 * identity token, which is not a JWT: it is always exchanged for a new one.
 */
export function tokenInfo(token: string): TokenInfo | undefined {
  const parts = token.split(".")
  if (parts.length !== 3 || !parts[1]) return undefined
  try {
    const claims = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as Record<string, unknown>
    if (typeof claims.jti !== "string" || !claims.jti) return undefined
    return {
      id: claims.jti,
      ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
    }
  } catch {
    return undefined
  }
}

/** Re-create when the token is not ours (no JWT) or expires within `before` seconds. */
export function needsRenewal(
  token: string | undefined,
  before: number,
  nowS: number,
): boolean {
  if (!token) return true
  const info = tokenInfo(token)
  if (!info) return true
  if (info.expiresAt === undefined) return false
  return info.expiresAt - nowS < before
}

/**
 * Descriptions keep each computer's tokens apart, and the parent apart from
 * the environments'. "shared" is the one container token of before the
 * sidecar.
 */
export function description(
  computerId: string,
  kind: "parent" | "shared" | { workspace: string },
) {
  return typeof kind === "string"
    ? `silicon-harbor:${computerId}:${kind}`
    : `silicon-harbor:${computerId}:ws:${kind.workspace}`
}

// ---------------------------------------------------------------------------
// Access API

export interface CreatedToken {
  token: string
  id: string
  expiresAt?: number
}

export interface ListedToken {
  id: string
  description?: string
}

export class ArtifactoryApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = "ArtifactoryApiError"
  }
}

/**
 * The three Access API calls; authenticated with the token passed in, which
 * is never logged. A failed call logs the whole response.
 */
export class ArtifactoryApi {
  private readonly fetchFn: typeof fetch
  private readonly baseUrl: string
  private readonly log: (entry: string) => void

  constructor(
    opts: {
      fetch?: typeof fetch
      baseUrl?: string
      log?: (entry: string) => void
    } = {},
  ) {
    this.fetchFn = opts.fetch ?? fetch
    this.baseUrl = opts.baseUrl ?? ARTIFACTORY_API_URL
    this.log = opts.log ?? (() => {})
  }

  /** `POST /access/api/v1/tokens` for the authenticated user (as `jfrog atc`). */
  async createToken(
    auth: string,
    opts: { description: string; expiresIn: number },
  ): Promise<CreatedToken> {
    const res = await this.call("POST", "/access/api/v1/tokens", auth, {
      description: opts.description,
      expires_in: opts.expiresIn,
    })
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    const token = typeof body.access_token === "string" ? body.access_token : ""
    if (!token)
      throw new ArtifactoryApiError(
        "Artifactory returned no token.",
        res.status,
      )
    const info = tokenInfo(token)
    const id =
      (typeof body.token_id === "string" && body.token_id) || info?.id || ""
    const expiresIn =
      typeof body.expires_in === "number" ? body.expires_in : undefined
    return {
      token,
      id,
      ...(info?.expiresAt !== undefined
        ? { expiresAt: info.expiresAt }
        : expiresIn !== undefined
          ? { expiresAt: Math.floor(Date.now() / 1000) + expiresIn }
          : {}),
    }
  }

  /** `GET /access/api/v1/tokens`: the authenticated user's own tokens. */
  async listTokens(auth: string): Promise<ListedToken[]> {
    const res = await this.call("GET", "/access/api/v1/tokens", auth)
    const body = (await res.json().catch(() => ({}))) as { tokens?: unknown }
    if (!Array.isArray(body.tokens)) return []
    return body.tokens.flatMap((t) => {
      const rec = t as Record<string, unknown>
      return typeof rec.token_id === "string"
        ? [
            {
              id: rec.token_id,
              ...(typeof rec.description === "string"
                ? { description: rec.description }
                : {}),
            },
          ]
        : []
    })
  }

  /** `DELETE /access/api/v1/tokens/<id>`; a token that is already gone is fine. */
  async revokeToken(auth: string, id: string): Promise<void> {
    await this.call(
      "DELETE",
      `/access/api/v1/tokens/${encodeURIComponent(id)}`,
      auth,
      undefined,
      [404],
    )
  }

  private async call(
    method: string,
    path: string,
    auth: string,
    body?: unknown,
    okStatuses: number[] = [],
  ): Promise<Response> {
    const url = `${this.baseUrl}${path}`
    const failed = (what: string) =>
      this.log(
        `artifactory: ${method} ${url} with ${describeToken(auth)} failed: ${what}`,
      )
    let res: Response
    try {
      res = await this.fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      })
    } catch (error) {
      failed(describeError(error))
      const reason =
        error instanceof Error
          ? error.cause instanceof Error
            ? error.cause.message
            : error.message
          : String(error)
      throw new ArtifactoryApiError(`Could not reach Artifactory (${reason}).`)
    }
    if (res.ok || okStatuses.includes(res.status)) return res
    failed(await describeResponse(res))
    throw new ArtifactoryApiError(
      res.status === 401 || res.status === 403
        ? `Artifactory rejected the token (HTTP ${res.status}).`
        : `Artifactory answered HTTP ${res.status}.`,
      res.status,
    )
  }
}

// ---------------------------------------------------------------------------
// Engine

/** What we need from Devsy's secret store (DevsyClient). */
export type TokenStore = ProviderStore

export interface ArtifactoryTokensDeps {
  store: TokenStore
  api: ArtifactoryApi
  /** A stable id of this installation (descriptions, clean-up). */
  computerId(): Promise<string>
  nowS?(): number
  log?(entry: string): void
}

export interface TokenState {
  configured: boolean
  user?: string
  parentExpiresAt?: number
}

export interface WorkspaceToken {
  /** `Bearer <token>`; undefined while Artifactory is not set up. */
  header?: string
  /** A new token was created (the sidecar needs it). */
  changed: boolean
  expiresAt?: number
}

/**
 * Keeps the parent and the environments' tokens current. Every call is safe
 * to repeat; calls run one at a time (two renewals of one token would each
 * create one).
 */
export class ArtifactoryTokens {
  private running: Promise<unknown> | null = null

  constructor(private readonly deps: ArtifactoryTokensDeps) {}

  private now(): number {
    return this.deps.nowS?.() ?? Math.floor(Date.now() / 1000)
  }

  private log(entry: string): void {
    this.deps.log?.(`artifactory: ${entry}`)
  }

  private async read(name: string): Promise<string | undefined> {
    const entries = await this.deps.store.listSecrets()
    const entry = entries.find((e) => e.name === name)
    if (entry?.availability !== "available") return undefined
    return (await this.deps.store.getSecret(name)) || undefined
  }

  async state(): Promise<TokenState> {
    const [parent, user] = await Promise.all([
      this.read(SECRET.parent),
      this.read(SECRET.user),
    ])
    const parentExpiresAt = parent ? tokenInfo(parent)?.expiresAt : undefined
    return {
      configured: parent !== undefined,
      ...(user ? { user } : {}),
      ...(parentExpiresAt !== undefined ? { parentExpiresAt } : {}),
    }
  }

  /**
   * First setup (or a replacement): the identity token the user pasted
   * creates a new parent token. Environments get their tokens from it when
   * they next need one.
   */
  async setup(identityToken: string, user: string): Promise<void> {
    await this.exclusive(async () => {
      const computerId = await this.deps.computerId()
      const parent = await this.deps.api.createToken(identityToken, {
        description: description(computerId, "parent"),
        expiresIn: PARENT_LIFETIME_S,
      })
      await this.deps.store.setSecret(SECRET.parent, parent.token)
      await this.deps.store.setSecret(SECRET.user, user)
      this.log("parent token created")
      await this.cleanUp(parent.token, computerId, parent.id)
    })
  }

  /**
   * An environment's token, re-created when less than half of `lifetimeS`
   * is left (or `force`). The old one is not revoked: requests in flight
   * finish with it, and it expires on its own.
   */
  workspaceToken(
    workspaceId: string,
    opts: { lifetimeS: number; force?: boolean },
  ): Promise<WorkspaceToken> {
    return this.exclusive(async () => {
      const parent = await this.currentParent()
      if (!parent) return { changed: false }
      const name = workspaceSecret(workspaceId)
      const stored = await this.read(name)
      const token = stored?.replace(/^Bearer /, "")
      if (
        !opts.force &&
        token &&
        // Ours expire; anything else (the placeholder) is replaced.
        tokenInfo(token)?.expiresAt !== undefined &&
        !needsRenewal(token, opts.lifetimeS / 2, this.now())
      )
        return {
          header: stored,
          changed: false,
          expiresAt: tokenInfo(token)?.expiresAt,
        }
      const computerId = await this.deps.computerId()
      const next = await this.deps.api.createToken(parent, {
        description: description(computerId, { workspace: workspaceId }),
        expiresIn: opts.lifetimeS,
      })
      const header = `Bearer ${next.token}`
      await this.deps.store.setSecret(name, header)
      this.log(`token for ${workspaceId} created`)
      return { header, changed: true, expiresAt: next.expiresAt }
    })
  }

  /** When an environment's stored token expires (seconds), if it has one. */
  async workspaceExpiry(workspaceId: string): Promise<number | undefined> {
    const stored = await this.read(workspaceSecret(workspaceId))
    return stored
      ? tokenInfo(stored.replace(/^Bearer /, ""))?.expiresAt
      : undefined
  }

  /** The environment is gone: revoke its tokens and forget the secret. */
  revokeWorkspace(workspaceId: string): Promise<void> {
    return this.exclusive(async () => {
      const parent = await this.read(SECRET.parent)
      if (parent) {
        const computerId = await this.deps.computerId()
        const wanted = description(computerId, { workspace: workspaceId })
        try {
          for (const t of await this.deps.api.listTokens(parent))
            if (t.description === wanted)
              await this.deps.api.revokeToken(parent, t.id)
        } catch (error) {
          this.log(
            `revoking ${workspaceId}'s tokens failed: ${(error as Error).message}`,
          )
        }
      }
      const name = workspaceSecret(workspaceId)
      if ((await this.deps.store.listSecrets()).some((e) => e.name === name))
        await this.deps.store.deleteSecret(name)
    })
  }

  /** Workspace ids that have a token secret here. */
  async workspacesWithTokens(): Promise<string[]> {
    return (await this.deps.store.listSecrets())
      .filter((e) => e.name.startsWith(WORKSPACE_SECRET_PREFIX))
      .map((e) =>
        e.name
          .slice(WORKSPACE_SECRET_PREFIX.length)
          .toLowerCase()
          .replace(/_/g, "-"),
      )
  }

  /**
   * "Remove": revoke every token of this computer (the environments', the
   * old shared one, then the parent) and forget them.
   */
  async remove(): Promise<void> {
    await this.exclusive(async () => {
      const parent = await this.read(SECRET.parent)
      if (parent) {
        const computerId = await this.deps.computerId()
        const parentId = tokenInfo(parent)?.id
        const ours = `silicon-harbor:${computerId}:`
        try {
          for (const t of await this.deps.api.listTokens(parent))
            if (t.description?.startsWith(ours) && t.id !== parentId)
              await this.deps.api.revokeToken(parent, t.id)
          if (parentId) await this.deps.api.revokeToken(parent, parentId)
        } catch (error) {
          this.log(`revoking failed: ${(error as Error).message}`)
        }
      }
      for (const e of await this.deps.store.listSecrets())
        if (
          e.name === SECRET.parent ||
          e.name === SECRET.user ||
          e.name === SECRET.legacyToken ||
          e.name.startsWith(WORKSPACE_SECRET_PREFIX)
        )
          await this.deps.store.deleteSecret(e.name)
      this.log("tokens removed")
    })
  }

  /**
   * Before the sidecar, one token for all environments sat in
   * /run/secrets. Forget it; environments started that way keep it until it
   * expires (at most 7 days) or they restart with the sidecar.
   */
  async forgetLegacyToken(): Promise<void> {
    if (
      (await this.deps.store.listSecrets()).some(
        (e) => e.name === SECRET.legacyToken,
      )
    ) {
      await this.deps.store.deleteSecret(SECRET.legacyToken)
      this.log("shared container token of before the sidecar forgotten")
    }
  }

  // -------------------------------------------------------------------------

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = (this.running ?? Promise.resolve())
      .catch(() => undefined)
      .then(fn)
    this.running = run.catch(() => undefined)
    return run
  }

  /** The parent token, re-created first when it is due. */
  private async currentParent(): Promise<string | undefined> {
    const parent = await this.read(SECRET.parent)
    if (!parent || !needsRenewal(parent, PARENT_RENEW_BEFORE_S, this.now()))
      return parent
    const computerId = await this.deps.computerId()
    const next = await this.deps.api.createToken(parent, {
      description: description(computerId, "parent"),
      expiresIn: PARENT_LIFETIME_S,
    })
    await this.deps.store.setSecret(SECRET.parent, next.token)
    this.log("parent token re-created")
    await this.cleanUp(next.token, computerId, next.id)
    return next.token
  }

  /** Re-creates the parent when due; true when it did. */
  async renewParent(): Promise<boolean> {
    return this.exclusive(async () => {
      const before = await this.read(SECRET.parent)
      return before !== undefined && (await this.currentParent()) !== before
    })
  }

  /**
   * Revokes this computer's other parent tokens, keeping `keepId`. Covers a
   * crash between creating a parent and revoking its predecessor.
   */
  private async cleanUp(
    auth: string,
    computerId: string,
    keepId: string,
  ): Promise<void> {
    if (!keepId) return
    const wanted = description(computerId, "parent")
    try {
      const tokens = await this.deps.api.listTokens(auth)
      for (const t of tokens)
        if (t.description === wanted && t.id !== keepId)
          await this.deps.api.revokeToken(auth, t.id)
    } catch (error) {
      // The old token expires on its own; never fail a renewal over it.
      this.log(`clean-up failed: ${(error as Error).message}`)
    }
  }
}
