import type {
  CredentialsStatus,
  SaveArtifactoryRequest,
  SaveClaudeCodeRequest,
  SiliconHarborApi,
} from "$shared/api"
import { credentialIssues, credentialsPending } from "../readiness"
import { attempt } from "./notifications.svelte"

/** Settings › Credentials: the sign-ins and keys environments use. */
export class CredentialStore {
  status = $state<CredentialsStatus | null>(null)
  checking = $state(false)
  saving = $state(false)
  loadError = $state("")
  private unsubscribe?: () => void

  /** A browser sign-in is waiting (its code may not be known yet). */
  signingIn = $derived(this.status?.github.signIn !== undefined)
  /** Sign-ins that need attention (not while checked or signing in). */
  issues = $derived(credentialIssues(this.status))
  /** A sign-in is still checked (IBM Cloud answers later) or signing in. */
  pending = $derived(credentialsPending(this.status))

  constructor(private readonly api: () => SiliconHarborApi) {}

  /**
   * Subscribes once (at app start, for the header's Ready status); every
   * call (also each time the pane opens or the window gets the focus) asks
   * for the status, which the main process checks again when it is over 10
   * minutes old. No check opens a browser.
   */
  async init(): Promise<void> {
    this.unsubscribe ??= this.api().onCredentialsChanged((status) => {
      this.status = status
    })
    await this.load(() => this.api().getCredentials())
  }

  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  check(): Promise<void> {
    return this.load(() => this.api().checkCredentials())
  }

  private async load(fn: () => Promise<CredentialsStatus>): Promise<void> {
    this.checking = true
    try {
      this.status = await fn()
      this.loadError = ""
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : String(error)
    } finally {
      this.checking = false
    }
  }

  signInGitHub() {
    return attempt("Could not sign in to github.ibm.com", () =>
      this.api().signInGitHub(),
    )
  }

  signInIbmCloud() {
    return attempt("Could not sign in to IBM Cloud", () =>
      this.api().signInIbmCloud(),
    )
  }

  cancelIbmCloudSignIn() {
    return attempt("Could not stop the IBM Cloud sign-in", () =>
      this.api().cancelIbmCloudSignIn(),
    )
  }

  cancelGitHubSignIn() {
    return attempt("Could not cancel the sign-in", () =>
      this.api().cancelGitHubSignIn(),
    )
  }

  /** True when saved (errors are shown as a notification). */
  async saveArtifactory(req: SaveArtifactoryRequest): Promise<boolean> {
    this.saving = true
    try {
      const status = await attempt("Could not save the token", () =>
        this.api().saveArtifactoryToken(req),
      )
      if (status) this.status = status
      return status !== undefined
    } finally {
      this.saving = false
    }
  }

  async removeArtifactory(): Promise<void> {
    const status = await attempt("Could not remove the token", () =>
      this.api().removeArtifactoryToken(),
    )
    if (status) this.status = status
  }

  /** True when saved (errors are shown as a notification). */
  async saveClaudeCode(req: SaveClaudeCodeRequest): Promise<boolean> {
    this.saving = true
    try {
      const status = await attempt("Could not save the key", () =>
        this.api().saveClaudeCodeKey(req),
      )
      if (status) this.status = status
      return status !== undefined
    } finally {
      this.saving = false
    }
  }

  async removeClaudeCode(): Promise<void> {
    const status = await attempt("Could not remove the key", () =>
      this.api().removeClaudeCodeKey(),
    )
    if (status) this.status = status
  }
}
