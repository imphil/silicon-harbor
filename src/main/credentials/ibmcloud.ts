import type { Host, StartedProcess } from "../requirements/host"

/**
 * IBM Cloud: the login of docker-credential-icr, which Docker (and so Devsy)
 * asks for icr.io container images.
 *
 * - `check` (0.2.0 and later) answers from the helper's stored token,
 *   refreshed when needed, and never opens the IBM Cloud login: Silicon
 *   Harbor's own checks use it.
 * - `get --show` opens the IBM Cloud login in the browser when there is no
 *   valid token: only when the user clicks "Sign in", so the login comes there
 *   and not in the middle of a container image download. If another `get`
 *   (a pull) already waits for a login, it opens that one's page again instead
 *   of a second login. Its answer holds the token, which is not read here.
 *
 * Both read the registry from stdin.
 */

export const ICR_REGISTRY = "icr.io"

/** `check` needs docker-credential-icr 0.2.0 or later. */
export const ICR_MIN_VERSION = "0.2.0"

/** The login in the browser may take a while; after this we stop waiting. */
export const ICR_LOGIN_TIMEOUT_MS = 10 * 60_000
/** `check` answers from the store or after a refresh. */
export const ICR_CHECK_TIMEOUT_MS = 60_000

/** Exit code of `check` when `get` would open the IBM Cloud login. */
const EXIT_SIGN_IN_NEEDED = 3
/** Exit code of `check` while another `get` waits for the login in the browser. */
const EXIT_SIGN_IN_WAITING = 4

export function findIcrHelper(
  host: Host,
  binDir: string,
): Promise<string | null> {
  return host.which("docker-credential-icr", [binDir])
}

export type IcrCheckResult =
  | { kind: "ok"; email?: string; name?: string }
  /** No valid token: `get` would open the IBM Cloud login. */
  | { kind: "signed-out" }
  /** Another `get` (a pull) waits for the login in the browser. */
  | { kind: "waiting" }
  /** Older than ICR_MIN_VERSION: no `check` command. */
  | { kind: "outdated" }
  | { kind: "failed"; detail: string }

export type IcrGetResult =
  | { kind: "ok" }
  | { kind: "failed"; detail: string }
  | { kind: "cancelled" }

/** A running `docker-credential-icr` command. */
export interface IcrRun<T> {
  done: Promise<T>
  cancel(): void
}

interface Finished {
  code: number | null
  stdout: string[]
  stderr: string[]
  cancelled: boolean
  timedOut: boolean
}

function runHelper(
  host: Host,
  helper: string,
  command: "get" | "check",
  timeoutMs: number,
): IcrRun<Finished> {
  const stdout: string[] = []
  const stderr: string[] = []
  let cancelled = false
  let timedOut = false
  const args = command === "get" ? ["get", "--show"] : ["check"]
  const process: StartedProcess = host.start(helper, args, {
    input: `${ICR_REGISTRY}\n`,
    onLine: (line, stream) => {
      if (stream === "stderr") stderr.push(line)
      // `get` prints the token: never kept.
      else if (command === "check") stdout.push(line)
    },
  })
  const timer = setTimeout(() => {
    timedOut = true
    process.kill()
  }, timeoutMs)
  return {
    done: process.done.then((code) => {
      clearTimeout(timer)
      return { code, stdout, stderr, cancelled, timedOut }
    }),
    cancel: () => {
      cancelled = true
      process.kill()
    },
  }
}

function failure(stderr: string[], code: number | null): string {
  const reason = stderr
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1)
  return reason
    ? `docker-credential-icr failed: ${reason}`
    : `docker-credential-icr failed (exit ${code}).`
}

/** `check`: the sign-in state, without ever opening the IBM Cloud login. */
export async function icrCheck(
  host: Host,
  helper: string,
): Promise<IcrCheckResult> {
  const r = await runHelper(host, helper, "check", ICR_CHECK_TIMEOUT_MS).done
  if (r.timedOut)
    return {
      kind: "failed",
      detail: "docker-credential-icr did not answer within a minute.",
    }
  if (r.code === EXIT_SIGN_IN_NEEDED) return { kind: "signed-out" }
  if (r.code === EXIT_SIGN_IN_WAITING) return { kind: "waiting" }
  // clap's answer to an unknown subcommand (exit 2).
  if (r.stderr.some((l) => l.includes("unrecognized subcommand")))
    return { kind: "outdated" }
  if (r.code !== 0) return { kind: "failed", detail: failure(r.stderr, r.code) }
  const account = parseAccount(r.stdout.join("\n"))
  return account
    ? { kind: "ok", ...account }
    : {
        kind: "failed",
        detail: "Unexpected answer from docker-credential-icr.",
      }
}

/** `get --show`: signs in, in the browser when needed. */
export function icrGet(host: Host, helper: string): IcrRun<IcrGetResult> {
  const run = runHelper(host, helper, "get", ICR_LOGIN_TIMEOUT_MS)
  return {
    cancel: run.cancel,
    done: run.done.then((r): IcrGetResult => {
      if (r.cancelled) return { kind: "cancelled" }
      if (r.timedOut)
        return {
          kind: "failed",
          detail: "The IBM Cloud sign-in was not finished within 10 minutes.",
        }
      if (r.code !== 0)
        return { kind: "failed", detail: failure(r.stderr, r.code) }
      return { kind: "ok" }
    }),
  }
}

/** `check`'s answer: {"ServerURL", "Email"?, "Name"?}. */
export function parseAccount(
  text: string,
): { email?: string; name?: string } | null {
  let answer: unknown
  try {
    answer = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof answer !== "object" || answer === null) return null
  const { Email, Name } = answer as Record<string, unknown>
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined)
  const email = str(Email)
  const name = str(Name)
  return { ...(email ? { email } : {}), ...(name ? { name } : {}) }
}
