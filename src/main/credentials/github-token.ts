import type { ProviderStore } from "./provider"
import { readSecret } from "./provider"
import { headerValue, noCredential, provider } from "./proxy-config"

/**
 * The credential sidecars' `Authorization` value for github.ibm.com, from
 * gh's own token (the same for every environment: GitHub can't issue
 * short-lived tokens for it). Never mounted into environments.
 */
export const GITHUB_SECRET = "SH_GITHUB_AUTH"

/** Before the sidecar: gh's token itself, in /run/secrets. */
export const LEGACY_GITHUB_SECRET = "SH_GITHUB_IBM_COM_TOKEN"

const GITHUB = provider("github")

export interface GitHubTokenDeps {
  store: ProviderStore
  /** `gh auth token --hostname github.ibm.com`; undefined when signed out. */
  token(): Promise<string | undefined>
  /** The account's login (hosts.yml); undefined when unknown. */
  login(): Promise<string | undefined>
  log?(entry: string): void
}

/**
 * Keeps GITHUB_SECRET current: gh's token as the header the sidecar sends,
 * or the placeholder itself after a sign-out (github.ibm.com rejects it).
 * GitHub cannot narrow an OAuth token, so this is gh's token itself; it
 * follows a new sign-in.
 */
export class GitHubToken {
  constructor(private readonly deps: GitHubTokenDeps) {}

  /** Whether gh is signed in, as of the last refresh. */
  signedIn = false

  /** Updates the secret; true when its value changed. */
  async refresh(): Promise<boolean> {
    const token = await this.deps.token().catch(() => undefined)
    this.signedIn = token !== undefined
    let header = noCredential(GITHUB)
    if (token) {
      const login = await this.deps.login().catch(() => undefined)
      if (!login) this.deps.log?.("github: login unknown, using x-access-token")
      header = headerValue(GITHUB.header, token, login ?? "x-access-token")
    }
    const stored = await readSecret(this.deps.store, GITHUB_SECRET)
    await this.forgetLegacy()
    if (header === stored) return false
    await this.deps.store.setSecret(GITHUB_SECRET, header)
    this.deps.log?.(
      token
        ? "github: token stored for the sidecars"
        : "github: signed out; sidecars get none",
    )
    return true
  }

  /** gh's token used to be mounted into environments; it isn't any more. */
  private async forgetLegacy(): Promise<void> {
    const entries = await this.deps.store.listSecrets()
    if (entries.some((e) => e.name === LEGACY_GITHUB_SECRET))
      await this.deps.store.deleteSecret(LEGACY_GITHUB_SECRET)
  }
}
