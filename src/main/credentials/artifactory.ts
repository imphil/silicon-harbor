/**
 * IBM Artifactory: the user creates an identity token on the Artifactory web
 * page (there is no sign-in flow we could drive) and pastes it into Silicon
 * Harbor once; artifactory-tokens.ts turns it into renewing tokens for the
 * environments' credential sidecars.
 */

/**
 * Where the user creates the identity token: eu-blue is reachable in every
 * VPN configuration. Only for that page, never for API calls.
 */
export const ARTIFACTORY_URL = "https://eu-blue.artifactory.swg-devops.com/"

/**
 * Every API call (token check, Access API). eu and na share their sign-ins;
 * eu-blue is for the web page only.
 */
export const ARTIFACTORY_API_URL = "https://eu.artifactory.swg-devops.com"

/** A file every token for our repositories can read; 200 proves the token works. */
export const ARTIFACTORY_CHECK_URL = `${ARTIFACTORY_API_URL}/artifactory/sys-chipdev-cloud-team-electric-vapor-el8-rpm-local/repodata/repomd.xml`

export type TokenCheck =
  | { kind: "ok" }
  | { kind: "invalid"; status: number }
  | { kind: "unknown"; detail: string }

/** Asks Artifactory whether it accepts the token. Failures go to `log`. */
export async function checkArtifactoryToken(
  token: string,
  opts: {
    fetch?: typeof fetch
    log?: (entry: string) => void
    timeoutMs?: number
  } = {},
): Promise<TokenCheck> {
  const fetchFn = opts.fetch ?? fetch
  const failed = (what: string) =>
    opts.log?.(
      `artifactory: GET ${ARTIFACTORY_CHECK_URL} with ${describeToken(token)} failed: ${what}`,
    )
  try {
    const res = await fetchFn(ARTIFACTORY_CHECK_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    })
    if (res.status === 200) {
      // Only the status matters; don't download the file.
      await res.body?.cancel().catch(() => {})
      return { kind: "ok" }
    }
    failed(await describeResponse(res))
    if (res.status === 401 || res.status === 403)
      return { kind: "invalid", status: res.status }
    return {
      kind: "unknown",
      detail: `Artifactory answered HTTP ${res.status}.`,
    }
  } catch (error) {
    failed(describeError(error))
    const reason =
      error instanceof Error && error.name === "TimeoutError"
        ? "no answer within 15 seconds"
        : error instanceof Error
          ? error.cause instanceof Error
            ? error.cause.message
            : error.message
          : String(error)
    return {
      kind: "unknown",
      detail: `Could not reach Artifactory (${reason}).`,
    }
  }
}

// ---------------------------------------------------------------------------
// Log entries for failed requests. They never contain the token sent; a
// refusal carries none either, so the response is logged in full.

/** Keeps a proxy's error page from flooding the log. */
const MAX_LOGGED_BODY = 64 * 1024

/**
 * The whole response: status line, every header (but cookie values) and
 * the body, one per line.
 */
export async function describeResponse(res: Response): Promise<string> {
  const lines = [
    `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`,
  ]
  res.headers.forEach((value, name) => {
    lines.push(`${name}: ${name === "set-cookie" ? "(not logged)" : value}`)
  })
  let body: string
  try {
    body = await res.text()
  } catch (error) {
    body = `(could not read the body: ${(error as Error).message})`
  }
  if (body.length > MAX_LOGGED_BODY)
    body = `${body.slice(0, MAX_LOGGED_BODY)}\n(${body.length - MAX_LOGGED_BODY} more characters not logged)`
  lines.push("", body || "(empty body)")
  return lines.join("\n")
}

/** A request that got no response: the error and its causes (DNS, TLS, reset). */
export function describeError(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; current && depth < 4; depth++) {
    if (current instanceof Error) {
      const code = (current as { code?: unknown }).code
      parts.push(
        `${current.name}: ${current.message}${typeof code === "string" ? ` (${code})` : ""}`,
      )
      current = current.cause
    } else {
      parts.push(String(current))
      break
    }
  }
  return parts.join(" <- ")
}

/**
 * What kind of token was sent, never the token: a JWT access token with its
 * issuer and expiry, or a reference/identity token by its length.
 */
export function describeToken(token: string): string {
  const parts = token.split(".")
  if (parts.length === 3 && parts[1]) {
    try {
      const claims = JSON.parse(
        Buffer.from(parts[1], "base64url").toString("utf8"),
      ) as Record<string, unknown>
      const exp =
        typeof claims.exp === "number"
          ? `expires ${new Date(claims.exp * 1000).toISOString()}`
          : "no expiry"
      const iss = typeof claims.iss === "string" ? `issuer ${claims.iss}, ` : ""
      return `an access token (${iss}${exp})`
    } catch {
      // not a JWT after all
    }
  }
  return `a reference token (${token.length} characters)`
}

/** A plausible w3id: an email address. */
export function validW3id(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254
}
