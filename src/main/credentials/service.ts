import type {
  ArtifactoryCredential,
  ClaudeCodeCredential,
  CredentialsStatus,
  GitHubCredential,
  IbmCloudCredential,
  SaveArtifactoryRequest,
  SaveClaudeCodeRequest,
} from "../../shared/api"
import type { SecretEntry } from "../devsy/schemas"
import type { Host } from "../requirements/host"
import {
  ARTIFACTORY_URL,
  checkArtifactoryToken,
  validW3id,
} from "./artifactory"
import {
  type ArtifactoryTokens,
  SECRET,
  type TokenState,
} from "./artifactory-tokens"
import {
  checkGitHubAccount,
  findGh,
  GIT_HOST,
  type GitHubSignIn,
  ghSignedIn,
} from "./github"
import {
  findIcrHelper,
  ICR_REGISTRY,
  type IcrGetResult,
  type IcrRun,
  icrCheck,
  icrGet,
} from "./ibmcloud"
import { checkLiteLlmKey, LITELLM_KEY_PAGE, type LiteLlmKey } from "./litellm"
import { ensureMarker, MARKER_SPEC } from "./managed"
import type { Sidecars } from "./sidecar"

/** Results older than this are checked again when the pane asks for them. */
export const STALE_AFTER_MS = 10 * 60_000

/**
 * How often tokens are renewed and delivered to the sidecars while the app
 * runs: a sidecar that restarted gets its tokens within this time.
 */
export const TICK_INTERVAL_MS = 60_000

/** Delay of the first tick after start (the environment list loads first). */
export const FIRST_TICK_DELAY_MS = 10_000

/** How often secrets of environments deleted outside the app are cleaned up. */
export const FORGET_INTERVAL_MS = 60 * 60_000

export interface DeliveryResult {
  delivered: number
  busy: number
  failed: number
}

/** What we need from Devsy's secret store (DevsyClient). */
export interface SecretStore {
  listSecrets(): Promise<SecretEntry[]>
  getSecret(name: string): Promise<string>
  setSecret(name: string, value: string): Promise<void>
  deleteSecret(name: string): Promise<void>
}

/** What we need of EnvironmentService. */
export interface EnvironmentAccess {
  /** Running environments without an operation of their own. */
  running(): string[]
  /** Every environment, or undefined before the first list loaded. */
  known(): Set<string> | undefined
  /** A quiet `up` of each: new mounts, configuration and tokens. */
  quietUp(ids: string[]): Promise<DeliveryResult>
  /** Sidecar states changed: show them. */
  sidecarsChanged(): void
}

/** What an `up` passes to Devsy for credentials. */
export interface UpCredentials {
  secrets: string[]
  credentialProxy?: string
  /** `--workspace-env` assignments (placeholders only). */
  env?: string[]
}

export interface CredentialServiceDeps {
  host: Host
  secrets: SecretStore
  signIn: GitHubSignIn
  /** Artifactory's parent token and the environments' tokens. */
  tokens: ArtifactoryTokens
  /** The environments' credential sidecars. */
  sidecars: Sidecars
  /** The LiteLLM key for Claude Code. */
  litellm: LiteLlmKey
  /** Set once EnvironmentService exists. */
  environments?(): EnvironmentAccess | undefined
  /** Our bin dir (docker-credential-icr may be there, see credential-helper.ts). */
  binDir: string
  onChange(status: CredentialsStatus): void
  fetch?: typeof fetch
  log?(entry: string): void
  now?(): number
}

/**
 * Settings › Credentials: the GitHub CLI sign-in, Artifactory, the IBM
 * Cloud login of docker-credential-icr and the LiteLLM key for Claude Code,
 * their status; and the credential sidecars that bring the tokens to the
 * environments. Values never leave the main process except into Devsy.
 */
export class CredentialService {
  private github: GitHubCredential = {
    host: GIT_HOST,
    state: "unknown",
    detail: "Not checked yet.",
  }
  private artifactory: ArtifactoryCredential = {
    url: ARTIFACTORY_URL,
    state: "unknown",
    detail: "Not checked yet.",
  }
  private ibmCloud: IbmCloudCredential = {
    registry: ICR_REGISTRY,
    state: "unknown",
    detail: "Not checked yet.",
  }
  private claudeCode: ClaudeCodeCredential = {
    url: LITELLM_KEY_PAGE,
    state: "unknown",
    detail: "Not checked yet.",
  }
  private checking: Promise<CredentialsStatus> | null = null
  /** When the last full check finished (ms), 0 before the first. */
  private lastCheck = 0
  private icr: IcrRun<IcrGetResult> | undefined
  private ibmCloudRun: Promise<void> | null = null
  /** Environments whose quiet `up` is still due (busy or failed before). */
  private pendingUp = new Set<string>()
  private ticking: Promise<void> | null = null
  private lastForget = 0

  constructor(private readonly deps: CredentialServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  current(): CredentialsStatus {
    const pending = this.deps.signIn.pending
    const github: GitHubCredential = { ...this.github }
    if (this.deps.signIn.active) github.signIn = pending ? { ...pending } : {}
    const renewalError = this.deps.sidecars.renewalError
    return {
      github,
      artifactory: {
        ...this.artifactory,
        ...(renewalError ? { renewalError } : {}),
      },
      ibmCloud: { ...this.ibmCloud },
      claudeCode: { ...this.claudeCode },
    }
  }

  /** The last result; checks first when never or over STALE_AFTER_MS ago. */
  async get(): Promise<CredentialsStatus> {
    if (this.lastCheck === 0 || this.now() - this.lastCheck > STALE_AFTER_MS)
      return this.check()
    return this.current()
  }

  /**
   * Runs all checks; concurrent callers share one run. None opens a browser:
   * the IBM Cloud check only asks for a stored or refreshed token (it is not
   * awaited; its result arrives as a change).
   */
  check(): Promise<CredentialsStatus> {
    this.checking ??= (async () => {
      void this.checkIbmCloud(false)
      await Promise.all([
        this.checkGitHub(),
        this.checkArtifactory(),
        this.checkClaudeCode(),
      ])
      this.lastCheck = this.now()
      return this.current()
    })().finally(() => {
      this.checking = null
    })
    return this.checking
  }

  /**
   * The IBM Cloud login in the browser, which only the user starts. Waits
   * for a check still running; signed in by then, nothing more happens.
   */
  async signInIbmCloud(): Promise<void> {
    await this.ibmCloudRun
    if (this.ibmCloud.state === "ok") return
    await this.checkIbmCloud(true)
  }

  /** Stops waiting for the IBM Cloud login (the helper is stopped). */
  cancelIbmCloudSignIn(): void {
    this.icr?.cancel()
  }

  /**
   * Called by GitHubSignIn when the sign-in starts, shows its code or ends
   * (from here or from the "This computer" fix); an ended one is checked.
   */
  signInChanged(): void {
    if (this.deps.signIn.active) this.emit()
    else {
      void this.checkGitHub()
      // A sign-in or sign-out changes the token the sidecars send, and
      // whether the placeholder is mounted.
      void this.deliverAll()
    }
  }

  /** Resolves when the sign-in ended; its result arrives as a change. */
  signInGitHub(): Promise<void> {
    return this.deps.signIn.run()
  }

  cancelGitHubSignIn(): void {
    this.deps.signIn.cancel()
  }

  /**
   * Sets Artifactory up with an identity token (or only changes the w3id):
   * creates Silicon Harbor's parent token, then new tokens for the running
   * environments, delivered with the new mounts.
   */
  async saveArtifactory(
    req: SaveArtifactoryRequest,
  ): Promise<CredentialsStatus> {
    const user = req.user.trim()
    const token = req.token.trim()
    if (!validW3id(user))
      throw new Error("Enter your w3id, the IBM email address you log in with.")
    if (/\s/.test(token))
      throw new Error(
        "The token contains spaces. Copy it again from Artifactory.",
      )
    const { tokens } = this.deps
    if (token) {
      try {
        await tokens.setup(token, user)
      } catch (error) {
        this.deps.log?.(
          `credentials: Artifactory setup failed: ${(error as Error).message}`,
        )
        throw error
      }
      this.deps.log?.("credentials: Artifactory set up")
    } else {
      if (!(await tokens.state()).configured)
        throw new Error(
          "Paste the identity token you created on the Artifactory page.",
        )
      await this.deps.secrets.setSecret(SECRET.user, user)
    }
    await this.deliverAll()
    await this.checkArtifactory()
    return this.current()
  }

  /** Revokes Silicon Harbor's Artifactory tokens; the sidecars get none. */
  async removeArtifactory(): Promise<CredentialsStatus> {
    await this.deps.tokens.remove()
    this.deps.log?.("credentials: Artifactory removed")
    await this.deliverAll()
    await this.checkArtifactory()
    return this.current()
  }

  /**
   * Stores the LiteLLM key for Claude Code after LiteLLM accepted it (or
   * could not be asked: outside the IBM network the key is kept and shown
   * as not checked). The sidecars get it at the next tick, right away.
   */
  async saveClaudeCode(req: SaveClaudeCodeRequest): Promise<CredentialsStatus> {
    const key = req.key.trim()
    if (!key) throw new Error("Paste the key you created on the LiteLLM page.")
    if (/\s/.test(key))
      throw new Error("The key contains spaces. Copy it again from LiteLLM.")
    const check = await checkLiteLlmKey(key, this.checkOptions())
    if (check.kind === "invalid")
      throw new Error(
        `LiteLLM does not accept this key (HTTP ${check.status}). Copy it again, or create a new one.`,
      )
    await this.deps.litellm.save(key)
    this.deps.log?.("credentials: LiteLLM key saved")
    this.setClaudeCode(claudeCodeStatus(check))
    await this.tick()
    return this.current()
  }

  /** Forgets the LiteLLM key; the sidecars send the placeholder again. */
  async removeClaudeCode(): Promise<CredentialsStatus> {
    await this.deps.litellm.remove()
    this.deps.log?.("credentials: LiteLLM key removed")
    this.setClaudeCode({ state: "missing", detail: "No key." })
    await this.tick()
    return this.current()
  }

  /** The environment was deleted: revoke its tokens, forget its secrets. */
  async environmentDeleted(id: string): Promise<void> {
    try {
      await this.deps.sidecars.forget(id)
    } catch (error) {
      this.deps.log?.(
        `credentials: forgetting ${id} failed: ${(error as Error).message}`,
      )
    }
  }

  /**
   * One step of the schedule: the parent token, each running environment's
   * token and sidecar, quiet `up`s still due, and once an hour the secrets
   * of environments deleted elsewhere. Concurrent callers share one run.
   */
  tick(): Promise<void> {
    this.ticking ??= this.runTick().finally(() => {
      this.ticking = null
    })
    return this.ticking
  }

  private async runTick(): Promise<void> {
    const envs = this.deps.environments?.()
    if (!envs) return
    try {
      await this.deps.tokens.renewParent()
    } catch (error) {
      this.deps.sidecars.renewalError = (error as Error).message
    }
    const running = envs.running()
    const { needsUp } = await this.deps.sidecars.tick(running)
    for (const id of needsUp) this.pendingUp.add(id)
    const due = [...this.pendingUp].filter((id) => running.includes(id))
    this.pendingUp = new Set(due)
    if (due.length > 0) await this.quietUp(envs, due)
    envs.sidecarsChanged()
    this.emit()
    await this.forgetDeleted(envs)
  }

  /**
   * After a change to the mounted secrets (sign-in, Artifactory set up or
   * removed): a quiet `up` of every running environment that has a
   * sidecar. Those without one would be re-created; they get it all at
   * their next start.
   */
  private async deliverAll(): Promise<void> {
    const envs = this.deps.environments?.()
    if (!envs) return
    try {
      const ids = await this.deps.sidecars.withSidecar(envs.running())
      for (const id of ids) this.pendingUp.add(id)
      await this.tick()
    } catch (error) {
      this.deps.log?.(
        `credentials: delivery failed: ${(error as Error).message}`,
      )
    }
  }

  private async quietUp(envs: EnvironmentAccess, ids: string[]): Promise<void> {
    try {
      const result = await envs.quietUp(ids)
      if (result.busy === 0 && result.failed === 0) this.pendingUp.clear()
      this.deps.log?.(
        `credentials: delivered to ${result.delivered} environment(s)${result.busy ? `, ${result.busy} busy` : ""}${result.failed ? `, ${result.failed} failed` : ""}`,
      )
    } catch (error) {
      this.deps.log?.(
        `credentials: delivery failed: ${(error as Error).message}`,
      )
    }
  }

  private async forgetDeleted(envs: EnvironmentAccess): Promise<void> {
    if (this.now() - this.lastForget < FORGET_INTERVAL_MS) return
    const known = envs.known()
    if (!known) return // the list never loaded: don't take that as "none"
    this.lastForget = this.now()
    try {
      await this.deps.sidecars.forgetOthers(known)
    } catch (error) {
      this.deps.log?.(
        `credentials: clean-up failed: ${(error as Error).message}`,
      )
    }
  }

  /** The schedule while the app runs: shortly after start, then every minute. */
  startSchedule(): () => void {
    void this.deps.tokens
      .forgetLegacyToken()
      .catch((error: unknown) =>
        this.deps.log?.(`credentials: ${(error as Error).message}`),
      )
    const first = setTimeout(() => void this.tick(), FIRST_TICK_DELAY_MS)
    const every = setInterval(() => void this.tick(), TICK_INTERVAL_MS)
    first.unref?.()
    every.unref?.()
    return () => {
      clearTimeout(first)
      clearInterval(every)
    }
  }

  /** The computer woke up: tokens may have expired while it slept. */
  wake(): void {
    void this.tick()
  }

  /**
   * Credentials for `devsy workspace up` of the environment: its sidecar's
   * configuration (`--credential-proxy`) and the mounted secrets (the CA,
   * the placeholders, the w3id, the marker last). Throws when Devsy's
   * secret store can't be used: starting without the sidecar would
   * re-create the container.
   */
  async upCredentials(id: string): Promise<UpCredentials> {
    let prepared: { secrets: string[]; credentialProxy: string; env: string[] }
    try {
      prepared = await this.deps.sidecars.prepare(id)
      await ensureMarker(this.deps.secrets)
    } catch (error) {
      throw new Error(
        `Could not prepare the credentials: ${(error as Error).message}`,
      )
    }
    this.pendingUp.delete(id)
    return {
      secrets: [...prepared.secrets, MARKER_SPEC], // last: the files are in place before it
      credentialProxy: prepared.credentialProxy,
      env: prepared.env,
    }
  }

  // -------------------------------------------------------------------------

  private stamp(): string {
    return new Date(this.now()).toISOString()
  }

  private async checkGitHub(): Promise<void> {
    const { host } = this.deps
    this.github = { ...(await githubStatus(host)), checkedAt: this.stamp() }
    this.emit()
  }

  private async checkArtifactory(): Promise<void> {
    this.artifactory = {
      ...(await this.artifactoryStatus()),
      checkedAt: this.stamp(),
    }
    if (
      this.artifactory.state === "invalid" ||
      this.artifactory.state === "unknown"
    )
      this.deps.log?.(
        `credentials: Artifactory ${this.artifactory.state}: ${this.artifactory.detail}`,
      )
    this.emit()
  }

  private checkOptions() {
    return {
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      ...(this.deps.log ? { log: this.deps.log } : {}),
    }
  }

  private async checkClaudeCode(): Promise<void> {
    let key: string | undefined
    try {
      key = await this.deps.litellm.key()
    } catch (error) {
      this.setClaudeCode({
        state: "unknown",
        detail: `Could not read your key from the password store: ${(error as Error).message}`,
      })
      return
    }
    if (!key) {
      this.setClaudeCode({ state: "missing", detail: "No key." })
      return
    }
    this.setClaudeCode(
      claudeCodeStatus(await checkLiteLlmKey(key, this.checkOptions())),
    )
  }

  private setClaudeCode(
    next: Omit<ClaudeCodeCredential, "url" | "checkedAt">,
  ): void {
    this.claudeCode = {
      url: LITELLM_KEY_PAGE,
      ...next,
      checkedAt: this.stamp(),
    }
    if (next.state === "invalid" || next.state === "unknown")
      this.deps.log?.(`credentials: LiteLLM ${next.state}: ${next.detail}`)
    this.emit()
  }

  /**
   * Asks docker-credential-icr whether it has a valid token (`check`, never
   * a browser). With `signIn` it first runs `get`, which opens the IBM Cloud
   * login when needed. One run at a time.
   */
  private checkIbmCloud(signIn: boolean): Promise<void> {
    this.ibmCloudRun ??= this.runIbmCloud(signIn).finally(() => {
      this.ibmCloudRun = null
    })
    return this.ibmCloudRun
  }

  private async runIbmCloud(signIn: boolean): Promise<void> {
    const helper = await findIcrHelper(this.deps.host, this.deps.binDir)
    if (!helper) {
      this.setIbmCloud({
        state: "no-helper",
        detail:
          "The IBM Cloud sign-in helper isn't installed. Install it under This computer.",
      })
      return
    }
    if (signIn) {
      const run = icrGet(this.deps.host, helper)
      this.icr = run
      this.ibmCloud = { ...this.ibmCloud, signingIn: true }
      this.emit()
      const result = await run.done
      this.icr = undefined
      if (result.kind === "cancelled") {
        this.setIbmCloud({
          state: "signed-out",
          detail: "Not signed in: the sign-in was cancelled.",
        })
        return
      }
      if (result.kind === "failed") {
        this.setIbmCloud({ state: "unknown", detail: result.detail })
        return
      }
    }
    const result = await icrCheck(this.deps.host, helper)
    switch (result.kind) {
      case "ok": {
        const who = result.email ?? result.name
        this.setIbmCloud({
          state: "ok",
          detail: who ? `Signed in as ${who}.` : "Signed in.",
          account: {
            ...(result.email ? { email: result.email } : {}),
            ...(result.name ? { name: result.name } : {}),
          },
        })
        break
      }
      case "signed-out":
        this.setIbmCloud({ state: "signed-out", detail: "Not signed in." })
        break
      case "waiting":
        this.setIbmCloud({
          state: "waiting",
          detail: "A sign-in to IBM Cloud is waiting in your browser.",
        })
        break
      case "outdated":
        this.setIbmCloud({
          state: "outdated",
          detail:
            "The IBM Cloud sign-in helper needs an update. Update it under This computer.",
        })
        break
      case "failed":
        this.setIbmCloud({ state: "unknown", detail: result.detail })
        break
    }
  }

  private setIbmCloud(
    next: Omit<IbmCloudCredential, "registry" | "checkedAt">,
  ): void {
    this.ibmCloud = { registry: ICR_REGISTRY, ...next, checkedAt: this.stamp() }
    this.deps.log?.(`credentials: IBM Cloud ${this.ibmCloud.state}`)
    this.emit()
  }

  private async artifactoryStatus(): Promise<ArtifactoryCredential> {
    const base = { url: ARTIFACTORY_URL }
    let tokenState: TokenState
    try {
      tokenState = await this.deps.tokens.state()
    } catch (error) {
      return {
        ...base,
        state: "unknown",
        detail: `Could not read your sign-in from the password store: ${(error as Error).message}`,
      }
    }
    const parentExpiresAt =
      tokenState.parentExpiresAt === undefined
        ? undefined
        : new Date(tokenState.parentExpiresAt * 1000).toISOString()
    const known = {
      ...base,
      ...(tokenState.user ? { user: tokenState.user } : {}),
      ...(parentExpiresAt ? { parentExpiresAt } : {}),
    }
    if (!tokenState.configured)
      return { ...known, state: "missing", detail: "Not signed in." }
    let token: string
    try {
      token = await this.deps.secrets.getSecret(SECRET.parent)
    } catch {
      return {
        ...known,
        state: "unknown",
        detail: "Could not read the sign-in from the password store.",
      }
    }
    const result = await checkArtifactoryToken(token, {
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      ...(this.deps.log ? { log: this.deps.log } : {}),
    })
    switch (result.kind) {
      case "ok":
        return {
          ...known,
          state: "ok",
          detail: tokenState.user
            ? `Signed in as ${tokenState.user}.`
            : "Signed in.",
        }
      case "invalid":
        return {
          ...known,
          state: "invalid",
          detail: `Artifactory no longer accepts the sign-in (HTTP ${result.status}). Sign in again with a new identity token.`,
        }
      case "unknown":
        return { ...known, state: "unknown", detail: result.detail }
    }
  }

  private emit(): void {
    this.deps.onChange(this.current())
  }
}

function claudeCodeStatus(
  check: Awaited<ReturnType<typeof checkLiteLlmKey>>,
): Omit<ClaudeCodeCredential, "url" | "checkedAt"> {
  switch (check.kind) {
    case "ok":
      return {
        state: "ok",
        detail: "Your key works.",
        ...(check.expiresAt ? { expiresAt: check.expiresAt } : {}),
      }
    case "invalid":
      return {
        state: "invalid",
        detail: `LiteLLM no longer accepts your key (HTTP ${check.status}). Create a new one.`,
      }
    case "unknown":
      return { state: "unknown", detail: check.detail }
  }
}

async function githubStatus(host: Host): Promise<GitHubCredential> {
  const base = { host: GIT_HOST }
  const gh = await findGh(host)
  if (!gh)
    return {
      ...base,
      state: "no-cli",
      detail:
        "The GitHub CLI is not installed. Install it under This computer.",
    }
  if (!(await ghSignedIn(host)))
    return { ...base, state: "signed-out", detail: "Not signed in." }
  const check = await checkGitHubAccount(host, gh)
  switch (check.kind) {
    case "ok": {
      const { login, name } = check.account
      return {
        ...base,
        state: "ok",
        detail: `Signed in as ${login}${name ? ` (${name})` : ""}.`,
        account: check.account,
        scopes: check.scopes,
      }
    }
    case "signed-out":
      return { ...base, state: "signed-out", detail: "Not signed in." }
    case "invalid":
      return { ...base, state: "invalid", detail: check.detail }
    case "unreachable":
      return { ...base, state: "unknown", detail: check.detail }
  }
}
