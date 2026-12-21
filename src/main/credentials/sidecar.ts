/**
 * The credential sidecars of the environments (docs/developer/credential-sidecar-plan.md,
 * work packages 3 and 4). Devsy runs one per environment
 * (`devsy workspace up --credential-proxy <secret>`); this keeps what it
 * needs in Devsy's secret store and hands it new tokens:
 *
 * - the CA (root and name-constrained intermediate) and the sidecars' host
 *   certificate, renewed before they expire;
 * - per environment, its configuration (SH_PROXY_WS_<ID>) and its own
 *   Artifactory token; gh's token and the LiteLLM key are the same for all;
 * - delivery: `devsy workspace credential sync` when a token changed or a
 *   sidecar waits for its tokens, a quiet `up` when its configuration
 *   changed.
 */

import { createHash } from "node:crypto"
import type { SidecarState } from "../../shared/api"
import {
  SECRET as ARTIFACTORY_SECRET,
  type ArtifactoryTokens,
  WORKSPACE_LIFETIME_S,
  type WorkspaceToken,
  workspaceSecret,
} from "./artifactory-tokens"
import {
  type CaMaterial,
  caNeedsRenewal,
  createCa,
  expiresAt,
  type HostCertificate,
  hostNeedsRenewal,
  issueHostCertificate,
} from "./ca"
import { GITHUB_SECRET, type GitHubToken } from "./github-token"
import { CLAUDE_CODE_ENV, LITELLM_SECRET, type LiteLlmKey } from "./litellm"
import { ARTIFACTORY_PLACEHOLDER, GITHUB_PLACEHOLDER } from "./placeholders"
import { mountSpec, type ProviderStore, readSecret } from "./provider"
import {
  buildProxyConfig,
  INTERCEPTED_HOSTS,
  noCredential,
  PROXY_SECRET_PREFIX,
  provider,
  proxySecret,
  workspaceIdOf,
} from "./proxy-config"

/** The CA and the host certificate, as JSON; never mounted. */
export const CA_SECRET = "SH_PROXY_CA"
export const HOST_SECRET = "SH_PROXY_HOST"

/** Mounted into /run/secrets: the root containers trust, and the placeholders. */
export const MOUNTS = {
  root: { name: "SH_CA", target: "EXTRA_CA_CERTS" },
  github: { name: "SH_PLACEHOLDER_GITHUB", target: "GITHUB_IBM_COM_TOKEN" },
  artifactory: {
    name: "SH_PLACEHOLDER_ARTIFACTORY",
    target: "ARTIFACTORY_TOKEN",
  },
  user: { name: ARTIFACTORY_SECRET.user, target: "IBM_USER" },
} as const

/** `devsy workspace credential status`. */
export type SidecarStatus = "missing" | "stopped" | "waiting" | "running"

export interface SidecarControl {
  status(workspaceId: string): Promise<SidecarStatus>
  sync(workspaceId: string, configSecret: string): Promise<void>
}

export interface SidecarsDeps {
  store: ProviderStore
  tokens: ArtifactoryTokens
  github: GitHubToken
  litellm: LiteLlmKey
  control: SidecarControl
  /** The environments' network; default Devsy's own (tests use their own). */
  network?: string
  /**
   * Certificates (PEM) the sidecars trust for the real servers besides the
   * public ones: should github.ibm.com or Artifactory use an IBM CA (tests:
   * the fake servers' CA).
   */
  upstreamCAs?: string
  now?(): Date
  log?(entry: string): void
}

/** What an `up` passes to Devsy for the environment's sidecar. */
export interface UpCredentials {
  /** `--secret` mount specs (without the marker, which the service adds). */
  secrets: string[]
  /** `--credential-proxy`. */
  credentialProxy: string
  /** `--workspace-env` assignments (placeholders only, never tokens). */
  env: string[]
}

export interface TickResult {
  /** Environments whose sidecar needs a quiet `up` (configuration changed, stopped). */
  needsUp: string[]
}

export class Sidecars {
  /** The digest of the tokens each sidecar holds, as far as we know. */
  private readonly delivered = new Map<string, string>()
  private readonly states = new Map<string, SidecarState>()
  private pki?: Promise<{ root: string; host: HostCertificate }>
  /** The last Artifactory token renewal's error, until one succeeds. */
  renewalError: string | undefined

  constructor(private readonly deps: SidecarsDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  private log(entry: string): void {
    this.deps.log?.(`sidecar: ${entry}`)
  }

  state(workspaceId: string): SidecarState | undefined {
    const s = this.states.get(workspaceId)
    return s ? { ...s } : undefined
  }

  private update(workspaceId: string, patch: Partial<SidecarState>): void {
    const next: SidecarState = {
      status: "unknown",
      ...this.states.get(workspaceId),
      ...patch,
    }
    for (const key of Object.keys(patch) as Array<keyof SidecarState>)
      if (patch[key] === undefined) delete next[key]
    this.states.set(workspaceId, next)
  }

  /**
   * For an `up` of the environment: everything its sidecar needs in place,
   * then the flags. Devsy writes the tokens into the sidecar itself.
   */
  async prepare(workspaceId: string): Promise<UpCredentials> {
    const { root, host } = await this.ensurePki()
    await this.deps.github.refresh()
    const values = await this.credentialValues(workspaceId)
    await this.writeConfig(workspaceId, root, host)
    this.delivered.set(workspaceId, values.digest)
    this.update(workspaceId, {
      deliveredAt: this.now().toISOString(),
      error: undefined,
    })
    return {
      secrets: await this.mounts(),
      credentialProxy: proxySecret(workspaceId),
      env: [...CLAUDE_CODE_ENV],
    }
  }

  /**
   * The schedule's step for the running environments: renew what is due and
   * bring each sidecar up to date. Never throws; failures are kept in the
   * environment's state and tried again next time.
   */
  async tick(running: string[]): Promise<TickResult> {
    const needsUp: string[] = []
    let pki: { root: string; host: HostCertificate }
    try {
      pki = await this.ensurePki()
      await this.deps.github.refresh()
    } catch (error) {
      for (const id of running)
        this.update(id, { error: (error as Error).message })
      this.log(`renewal failed: ${(error as Error).message}`)
      return { needsUp }
    }
    for (const id of running) {
      try {
        if (await this.tickOne(id, pki)) needsUp.push(id)
      } catch (error) {
        this.update(id, { error: (error as Error).message })
        this.log(`${id}: ${(error as Error).message}`)
      }
    }
    return { needsUp }
  }

  /** True when the environment needs a quiet `up`. */
  private async tickOne(
    workspaceId: string,
    pki: { root: string; host: HostCertificate },
  ): Promise<boolean> {
    const status = await this.deps.control.status(workspaceId)
    this.update(workspaceId, { status })
    // Started before the sidecar existed: its next start brings one (and
    // re-creates the container); not in the background.
    if (status === "missing") return false
    const values = await this.credentialValues(workspaceId)
    if (await this.writeConfig(workspaceId, pki.root, pki.host)) {
      this.log(`${workspaceId}: configuration changed`)
      return true
    }
    if (status === "stopped") return true
    if (
      status === "waiting" ||
      this.delivered.get(workspaceId) !== values.digest
    ) {
      await this.deps.control.sync(workspaceId, proxySecret(workspaceId))
      this.delivered.set(workspaceId, values.digest)
      this.update(workspaceId, {
        status: "running",
        deliveredAt: this.now().toISOString(),
        error: undefined,
      })
      this.log(`${workspaceId}: tokens delivered`)
    } else {
      this.update(workspaceId, { error: undefined })
    }
    return false
  }

  /**
   * Of these running environments, the ones with a sidecar: a quiet `up`
   * of the others would re-create their containers.
   */
  async withSidecar(running: string[]): Promise<string[]> {
    const result: string[] = []
    for (const id of running) {
      try {
        const status = await this.deps.control.status(id)
        this.update(id, { status })
        if (status !== "missing") result.push(id)
      } catch (error) {
        this.update(id, { error: (error as Error).message })
      }
    }
    return result
  }

  /** The environment was deleted: its tokens and configuration go. */
  async forget(workspaceId: string): Promise<void> {
    await this.deps.tokens.revokeWorkspace(workspaceId)
    const name = proxySecret(workspaceId)
    if ((await this.deps.store.listSecrets()).some((e) => e.name === name))
      await this.deps.store.deleteSecret(name)
    this.delivered.delete(workspaceId)
    this.states.delete(workspaceId)
    this.log(`${workspaceId}: forgotten`)
  }

  /** Forgets environments deleted outside Silicon Harbor. */
  async forgetOthers(known: Set<string>): Promise<void> {
    const ids = new Set(await this.deps.tokens.workspacesWithTokens())
    for (const e of await this.deps.store.listSecrets())
      if (e.name.startsWith(PROXY_SECRET_PREFIX))
        ids.add(workspaceIdOf(e.name.slice(PROXY_SECRET_PREFIX.length)))
    for (const id of ids) if (!known.has(id)) await this.forget(id)
  }

  // -------------------------------------------------------------------------

  /**
   * The header values the environment's sidecar should hold, stored where
   * its configuration points, and their digest. Without a token a provider
   * gets its placeholder (see noCredential).
   */
  private async credentialValues(
    workspaceId: string,
  ): Promise<{ digest: string }> {
    const name = workspaceSecret(workspaceId)
    let token: WorkspaceToken
    try {
      token = await this.deps.tokens.workspaceToken(workspaceId, {
        lifetimeS: WORKSPACE_LIFETIME_S,
      })
      this.renewalError = undefined
    } catch (error) {
      // Artifactory unreachable: keep what the sidecar has; next time again.
      this.renewalError = (error as Error).message
      this.log(`${workspaceId}: token renewal failed: ${this.renewalError}`)
      token = {
        header: await readSecret(this.deps.store, name),
        changed: false,
        expiresAt: await this.deps.tokens.workspaceExpiry(workspaceId),
      }
    }
    let artifactory = token.header
    if (!artifactory) {
      artifactory = noCredential(provider("artifactory"))
      if ((await readSecret(this.deps.store, name)) !== artifactory)
        await this.deps.store.setSecret(name, artifactory)
    }
    this.update(workspaceId, {
      tokenExpiresAt:
        token.expiresAt !== undefined
          ? new Date(token.expiresAt * 1000).toISOString()
          : undefined,
    })
    const github =
      (await readSecret(this.deps.store, GITHUB_SECRET)) ??
      noCredential(provider("github"))
    const litellm = await this.deps.litellm.header()
    const digest = createHash("sha256")
      .update(github)
      .update("\0")
      .update(artifactory)
      .update("\0")
      .update(litellm)
      .digest("hex")
    return { digest }
  }

  /**
   * Stores the environment's configuration; true when it wrote it (a running
   * sidecar has another one then and needs an `up`).
   */
  private async writeConfig(
    workspaceId: string,
    root: string,
    host: HostCertificate,
  ): Promise<boolean> {
    const config = JSON.stringify(
      buildProxyConfig({
        workspaceId,
        root,
        host,
        credentials: {
          github: GITHUB_SECRET,
          artifactory: workspaceSecret(workspaceId),
          litellm: LITELLM_SECRET,
        },
        ...(this.deps.network ? { network: this.deps.network } : {}),
        ...(this.deps.upstreamCAs
          ? { upstreamCAs: this.deps.upstreamCAs }
          : {}),
      }),
    )
    const name = proxySecret(workspaceId)
    const stored = await readSecret(this.deps.store, name)
    if (stored === config) return false
    await this.deps.store.setSecret(name, config)
    return true
  }

  /**
   * The mounted secrets: the root always; a provider's placeholder while it
   * has a token (the base images build netrc and the JFrog CLI
   * configuration from these files); the w3id when set.
   */
  private async mounts(): Promise<string[]> {
    const specs = [mountSpec(MOUNTS.root.name, MOUNTS.root.target)]
    const placeholders = [
      {
        mount: MOUNTS.github,
        value: GITHUB_PLACEHOLDER,
        on: this.deps.github.signedIn,
      },
      {
        mount: MOUNTS.artifactory,
        value: ARTIFACTORY_PLACEHOLDER,
        on: (await this.deps.tokens.state()).configured,
      },
    ]
    for (const { mount, value, on } of placeholders) {
      if (!on) continue
      if ((await readSecret(this.deps.store, mount.name)) !== value)
        await this.deps.store.setSecret(mount.name, value)
      specs.push(mountSpec(mount.name, mount.target))
    }
    if (await readSecret(this.deps.store, MOUNTS.user.name))
      specs.push(mountSpec(MOUNTS.user.name, MOUNTS.user.target))
    return specs
  }

  /** The CA and host certificate, created or renewed when due; one run at a time. */
  private ensurePki(): Promise<{ root: string; host: HostCertificate }> {
    const run = (this.pki ?? Promise.resolve(undefined))
      .catch(() => undefined)
      .then(() => this.loadPki())
    this.pki = run
    return run
  }

  private async loadPki(): Promise<{ root: string; host: HostCertificate }> {
    const now = this.now()
    let ca = parseJson<CaMaterial>(await readSecret(this.deps.store, CA_SECRET))
    let host = parseJson<HostCertificate>(
      await readSecret(this.deps.store, HOST_SECRET),
    )
    if (!ca || caNeedsRenewal(ca, INTERCEPTED_HOSTS, now)) {
      ca = createCa(INTERCEPTED_HOSTS, now)
      await this.deps.store.setSecret(CA_SECRET, JSON.stringify(ca))
      host = undefined
      this.log(
        `new CA, valid until ${expiresAt(ca.intermediate).toISOString()}`,
      )
    }
    if ((await readSecret(this.deps.store, MOUNTS.root.name)) !== ca.root)
      await this.deps.store.setSecret(MOUNTS.root.name, ca.root)
    if (!host || hostNeedsRenewal(host, ca, INTERCEPTED_HOSTS, now)) {
      host = issueHostCertificate(ca, INTERCEPTED_HOSTS, now)
      await this.deps.store.setSecret(HOST_SECRET, JSON.stringify(host))
      this.log(
        `new host certificate, valid until ${expiresAt(host.certificate).toISOString()}`,
      )
    }
    return { root: ca.root, host }
  }
}

function parseJson<T>(text: string | undefined): T | undefined {
  if (!text) return undefined
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}
