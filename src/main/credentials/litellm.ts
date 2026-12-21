/**
 * Claude Code in environments, through IBM's LiteLLM gateway (ete-litellm).
 *
 * The user creates an API key on LiteLLM's page and pastes it into Silicon
 * Harbor once. Environments get the gateway's address and a placeholder as
 * Claude Code's credential (CLAUDE_CODE_ENV); their credential sidecar swaps
 * the placeholder for the key on requests to the gateway. Silicon Harbor
 * creates no keys of its own: every sidecar gets the user's key, as with
 * gh's token.
 */

import { describeError, describeResponse } from "./artifactory"
import { LITELLM_PLACEHOLDER } from "./placeholders"
import type { ProviderStore } from "./provider"
import { readSecret } from "./provider"
import { headerValue, noCredential, provider } from "./proxy-config"

const LITELLM = provider("litellm")

/** The gateway: API calls and the address Claude Code is given. */
export const LITELLM_API_URL = `https://${LITELLM.hosts[0]}`

/** Where the user creates a key (ete-litellm.bx.cloud9.ibm.com redirects here). */
export const LITELLM_KEY_PAGE = `${LITELLM_API_URL}/ui/api-keys/?create=true`

/** The sidecars' `Authorization` value for the gateway; never mounted. */
export const LITELLM_SECRET = "SH_LITELLM_AUTH"

/**
 * What every environment gets with `--workspace-env`, whether or not a key
 * is set up: without one, the gateway rejects the placeholder and Claude
 * Code says so. Devsy merges these into the environment's env file and
 * never removes one, so they can't depend on the key.
 */
export const CLAUDE_CODE_ENV = [
  `ANTHROPIC_BASE_URL=${LITELLM_API_URL}`,
  `ANTHROPIC_AUTH_TOKEN=${LITELLM_PLACEHOLDER}`,
]

/** Any model call needs a valid key; /v1/models proves it without cost. */
export const LITELLM_CHECK_URL = `${LITELLM_API_URL}/v1/models`

/** Details of the calling key; keys limited to model calls may not get them. */
export const LITELLM_KEY_INFO_URL = `${LITELLM_API_URL}/key/info`

export type KeyCheck =
  | { kind: "ok"; expiresAt?: string }
  | { kind: "invalid"; status: number }
  | { kind: "unknown"; detail: string }

interface CheckOptions {
  fetch?: typeof fetch
  log?: (entry: string) => void
  timeoutMs?: number
}

/**
 * Asks the gateway whether it accepts the key, and when it expires (best
 * effort). Failures go to `log`, never the key.
 */
export async function checkLiteLlmKey(
  key: string,
  opts: CheckOptions = {},
): Promise<KeyCheck> {
  const fetchFn = opts.fetch ?? fetch
  const timeoutMs = opts.timeoutMs ?? 15_000
  const failed = (what: string) =>
    opts.log?.(
      `litellm: GET ${LITELLM_CHECK_URL} with a key (${key.length} characters) failed: ${what}`,
    )
  let res: Response
  try {
    res = await fetchFn(LITELLM_CHECK_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    failed(describeError(error))
    const reason =
      error instanceof Error && error.name === "TimeoutError"
        ? `no answer within ${Math.round(timeoutMs / 1000)} seconds`
        : error instanceof Error
          ? error.cause instanceof Error
            ? error.cause.message
            : error.message
          : String(error)
    return {
      kind: "unknown",
      detail: `Could not reach LiteLLM (${reason}). It is only reachable in the IBM network.`,
    }
  }
  if (res.status !== 200) {
    failed(await describeResponse(res))
    if (res.status === 401 || res.status === 403)
      return { kind: "invalid", status: res.status }
    return { kind: "unknown", detail: `LiteLLM answered HTTP ${res.status}.` }
  }
  await res.body?.cancel().catch(() => {})
  return { kind: "ok", ...(await keyInfo(key, fetchFn, timeoutMs)) }
}

/** When the key expires, if the gateway tells; else nothing. */
async function keyInfo(
  key: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ expiresAt?: string }> {
  try {
    const res = await fetchFn(LITELLM_KEY_INFO_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {})
      return {}
    }
    const body = (await res.json()) as { info?: { expires?: unknown } }
    const expires =
      typeof body.info?.expires === "string"
        ? new Date(body.info.expires)
        : undefined
    return expires && !Number.isNaN(expires.getTime())
      ? { expiresAt: expires.toISOString() }
      : {}
  } catch {
    return {}
  }
}

/**
 * The user's key in Devsy's secret store, as the header the sidecars send;
 * without a key, the placeholder itself (which the gateway rejects), so
 * the sidecars' configuration never changes with it.
 */
export class LiteLlmKey {
  constructor(private readonly store: ProviderStore) {}

  /** The stored key, or undefined when none is set up. */
  async key(): Promise<string | undefined> {
    const header = await readSecret(this.store, LITELLM_SECRET)
    if (!header || header === noCredential(LITELLM)) return undefined
    return header.replace(/^Bearer /, "")
  }

  async save(key: string): Promise<void> {
    await this.store.setSecret(
      LITELLM_SECRET,
      headerValue(LITELLM.header, key, ""),
    )
  }

  async remove(): Promise<void> {
    await this.store.setSecret(LITELLM_SECRET, noCredential(LITELLM))
  }

  /** The header the sidecars get; stores the placeholder when there is none. */
  async header(): Promise<string> {
    const stored = await readSecret(this.store, LITELLM_SECRET)
    if (stored) return stored
    const none = noCredential(LITELLM)
    await this.store.setSecret(LITELLM_SECRET, none)
    return none
  }
}
