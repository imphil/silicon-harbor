/**
 * What the credential sidecar of an environment intercepts, and the
 * configuration Devsy reads for it (`devsy workspace up --credential-proxy
 * <secret>`, fork phw.11; docs/developer/credential-sidecar-plan.md).
 */

import type { HostCertificate } from "./ca"
import {
  ARTIFACTORY_PLACEHOLDER,
  GITHUB_PLACEHOLDER,
  LITELLM_PLACEHOLDER,
} from "./placeholders"

export type ProviderId = "github" | "artifactory" | "litellm"

/**
 * How a provider's real `Authorization` header is formed. A setting per
 * provider, so the checks against the real services only change this.
 */
export type HeaderFormat = { scheme: "bearer" } | { scheme: "basic" }

export interface SidecarProvider {
  id: ProviderId
  hosts: string[]
  placeholder: string
  header: HeaderFormat
}

export const PROVIDERS: SidecarProvider[] = [
  {
    id: "github",
    hosts: ["github.ibm.com"],
    placeholder: GITHUB_PLACEHOLDER,
    // Basic with the account's login: git takes only Basic, and the REST
    // API takes it too.
    header: { scheme: "basic" },
  },
  {
    id: "artifactory",
    hosts: ["eu.artifactory.swg-devops.com", "na.artifactory.swg-devops.com"],
    placeholder: ARTIFACTORY_PLACEHOLDER,
    header: { scheme: "bearer" },
  },
  {
    // IBM's LiteLLM gateway, for Claude Code (litellm.ts).
    id: "litellm",
    hosts: ["ete-litellm.ai-models.vpc-int.res.ibm.com"],
    placeholder: LITELLM_PLACEHOLDER,
    header: { scheme: "bearer" },
  },
]

export function provider(id: ProviderId): SidecarProvider {
  const found = PROVIDERS.find((p) => p.id === id)
  if (!found) throw new Error(`unknown provider ${id}`)
  return found
}

/** Every intercepted host; the CA is constrained to exactly these. */
export const INTERCEPTED_HOSTS = PROVIDERS.flatMap((p) => p.hosts)

/** Every environment's host name ends in this (some tools want ibm.com). */
export const HOSTNAME_SUFFIX = ".silicon-harbor.ibm.com"

/** Linux allows 64 bytes; the workspace id is shortened to fit. */
const MAX_HOSTNAME = 64

/** `<workspace id>.silicon-harbor.ibm.com`, within the length limit. */
export function hostnameFor(workspaceId: string): string {
  const room = MAX_HOSTNAME - HOSTNAME_SUFFIX.length
  const label = workspaceId.slice(0, room).replace(/-+$/, "") || "environment"
  return `${label}${HOSTNAME_SUFFIX}`
}

/** The header value for a provider's token. */
export function headerValue(
  format: HeaderFormat,
  token: string,
  user: string,
): string {
  switch (format.scheme) {
    case "bearer":
      return `Bearer ${token}`
    case "basic":
      return `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`
  }
}

/**
 * Devsy secret names. Workspace ids are `[0-9a-z-]`, so the upper-cased id
 * with `_` for `-` is unambiguous.
 */
export function secretKey(workspaceId: string): string {
  return workspaceId.toUpperCase().replace(/-/g, "_")
}

/** The reverse of secretKey. */
export function workspaceIdOf(key: string): string {
  return key.toLowerCase().replace(/_/g, "-")
}

export const PROXY_SECRET_PREFIX = "SH_PROXY_WS_"

export function proxySecret(workspaceId: string): string {
  return `${PROXY_SECRET_PREFIX}${secretKey(workspaceId)}`
}

/** Devsy's configuration format (pkg/credentialproxy/config.go). */
export interface ProxyConfig {
  ca: string
  /** Extra certificates the sidecar trusts for the real servers. */
  upstreamCAs?: string
  /**
   * The user-defined bridge network of the holder. Unset in the app: Devsy's
   * own (`devsy-credential-proxy`), which it creates and labels. Tests set
   * their own.
   */
  network?: string
  hostname: string
  hosts: Array<{
    name: string
    placeholder: string
    certificate: string
    key: string
    credential: string
  }>
}

/**
 * The header value for a provider without a token (signed out, not set up):
 * its own placeholder, which the service rejects as it would the
 * placeholder passed through. Keeps every host in the configuration, so a
 * sign-in only needs `credential sync`, not a new sidecar.
 */
export function noCredential(provider: SidecarProvider): string {
  return `Bearer ${provider.placeholder}`
}

/**
 * The configuration of one environment's sidecar. `credentials` names the
 * Devsy secret holding each provider's header value.
 */
export function buildProxyConfig(p: {
  workspaceId: string
  root: string
  host: HostCertificate
  credentials: Record<ProviderId, string>
  network?: string
  upstreamCAs?: string
}): ProxyConfig {
  return {
    ca: p.root,
    ...(p.upstreamCAs ? { upstreamCAs: p.upstreamCAs } : {}),
    ...(p.network ? { network: p.network } : {}),
    hostname: hostnameFor(p.workspaceId),
    hosts: PROVIDERS.flatMap((provider) =>
      provider.hosts.map((name) => ({
        name,
        placeholder: provider.placeholder,
        certificate: p.host.certificate,
        key: p.host.key,
        credential: p.credentials[provider.id],
      })),
    ),
  }
}
