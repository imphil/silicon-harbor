import { GitHubToken } from "../credentials/github-token"
import { LiteLlmKey } from "../credentials/litellm"
import type { DeliveryResult, EnvironmentAccess } from "../credentials/service"
import { type SidecarStatus, Sidecars } from "../credentials/sidecar"
import { FakeArtifactory, FakeStore, tokensFor } from "./fake-artifactory"

/** `devsy workspace credential status/sync`, recorded. */
export class FakeControl {
  statuses = new Map<string, SidecarStatus>()
  syncs: string[] = []
  failSync = false

  async status(id: string): Promise<SidecarStatus> {
    return this.statuses.get(id) ?? "running"
  }

  async sync(id: string, secret: string): Promise<void> {
    if (this.failSync) throw new Error("sync failed")
    this.syncs.push(`${id} ${secret}`)
    this.statuses.set(id, "running")
  }
}

/** EnvironmentService as the credential service sees it. */
export class FakeEnvironments implements EnvironmentAccess {
  runningIds: string[] = []
  knownIds: Set<string> | undefined
  ups: string[] = []
  busyOnce = new Set<string>()
  /** Runs what an `up` would: the environment's credentials. */
  onUp: (id: string) => Promise<void> = async () => {}

  running(): string[] {
    return [...this.runningIds]
  }
  known(): Set<string> | undefined {
    return this.knownIds
  }
  async quietUp(ids: string[]): Promise<DeliveryResult> {
    const result = { delivered: 0, busy: 0, failed: 0 }
    for (const id of ids) {
      if (this.busyOnce.delete(id)) {
        result.busy++
        continue
      }
      await this.onUp(id)
      this.ups.push(id)
      result.delivered++
    }
    return result
  }
  sidecarsChanged(): void {}
}

/**
 * Artifactory, gh and the sidecars on one clock (Artifactory's, seconds).
 * gh is signed in as `dev` with gho_x until changed.
 */
export function sidecarWorld() {
  const art = new FakeArtifactory()
  const store = new FakeStore()
  const { tokens } = tokensFor(store, art)
  const gh = { token: "gho_x" as string | undefined, fail: false }
  const github = new GitHubToken({
    store,
    token: async () => {
      if (gh.fail) throw new Error("gh failed")
      return gh.token
    },
    login: async () => "dev",
  })
  const control = new FakeControl()
  const log: string[] = []
  const litellm = new LiteLlmKey(store)
  const sidecars = new Sidecars({
    store,
    tokens,
    github,
    litellm,
    control,
    now: () => new Date(art.clock.s * 1000),
    log: (entry) => log.push(entry),
  })
  return { art, store, tokens, gh, github, litellm, control, sidecars, log }
}
