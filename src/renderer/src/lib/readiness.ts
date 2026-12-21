import type {
  ArtifactoryCredential,
  ClaudeCodeCredential,
  CredentialsStatus,
  GitHubCredential,
  IbmCloudCredential,
  RequirementId,
  RequirementStatus,
} from "$shared/api"

/**
 * Whether Silicon Harbor is ready: "This computer" (the requirements) and
 * Credentials (the sign-ins). The header's Ready / issue status and the
 * warning bar on the environments page combine both.
 */

export type CheckState = RequirementStatus["state"]

export type CredentialId = keyof CredentialsStatus

export function githubState(g: GitHubCredential): CheckState {
  if (g.signIn) return "working"
  if (g.state === "ok") return "ok"
  if (!g.checkedAt) return "working"
  return g.state === "unknown" || g.state === "invalid" ? "warn" : "missing"
}

export function ibmCloudState(c: IbmCloudCredential): CheckState {
  if (c.signingIn || c.state === "waiting") return "working"
  if (c.state === "ok") return "ok"
  // The IBM Cloud check is not awaited: "Not checked yet" until it answers.
  if (!c.checkedAt) return "working"
  return c.state === "unknown" || c.state === "outdated" ? "warn" : "missing"
}

export function artifactoryState(a: ArtifactoryCredential): CheckState {
  if (a.state === "ok") return "ok"
  if (!a.checkedAt) return "working"
  return a.state === "missing" ? "missing" : "warn"
}

export function claudeCodeState(c: ClaudeCodeCredential): CheckState {
  if (c.state === "ok") return "ok"
  if (!c.checkedAt) return "working"
  return c.state === "missing" ? "missing" : "warn"
}

export interface CredentialIssue {
  id: CredentialId
  title: string
  state: "missing" | "warn"
  detail: string
}

/**
 * The "This computer" row that also reports a sign-in's tool or state (gh
 * signed out, docker-credential-icr missing): when it is an issue there, the
 * header does not count the sign-in a second time.
 */
const SAME_AS: Partial<Record<CredentialId, RequirementId>> = {
  github: "git-credentials",
  ibmCloud: "credential-helper",
}

/** The sign-ins that need attention, in the order of the Credentials page. */
export function credentialIssues(
  status: CredentialsStatus | null,
): CredentialIssue[] {
  if (!status) return []
  const { github, artifactory, ibmCloud, claudeCode } = status
  const all: (CredentialIssue | null)[] = [
    issue("github", github.host, githubState(github), github.detail),
    issue(
      "artifactory",
      "Artifactory",
      artifactoryState(artifactory),
      artifactory.detail,
    ),
    issue("ibmCloud", "IBM Cloud", ibmCloudState(ibmCloud), ibmCloud.detail),
    // Claude Code is optional: no key is no issue, a key that fails is.
    claudeCodeState(claudeCode) === "warn"
      ? issue("claudeCode", "Claude Code", "warn", claudeCode.detail)
      : null,
  ]
  return all.filter((i): i is CredentialIssue => i !== null)
}

function issue(
  id: CredentialId,
  title: string,
  state: CheckState,
  detail: string,
): CredentialIssue | null {
  return state === "missing" || state === "warn"
    ? { id, title, state, detail }
    : null
}

/** True while a sign-in is checked or being signed in to. */
export function credentialsPending(status: CredentialsStatus | null): boolean {
  if (!status) return true
  return (
    githubState(status.github) === "working" ||
    artifactoryState(status.artifactory) === "working" ||
    ibmCloudState(status.ibmCloud) === "working" ||
    claudeCodeState(status.claudeCode) === "working"
  )
}

export interface Health {
  kind: "ready" | "issues" | "unknown" | "checking"
  /** Issues on This computer plus sign-ins (each counted once). */
  count: number
  label: string
  title: string
  /** Where a click leads: the page with the first thing to fix. */
  href: "#/settings/computer" | "#/settings/credentials"
}

/** Sign-in issues not already shown as an issue under "This computer". */
export function extraCredentialIssues(
  status: CredentialsStatus | null,
  requirementIssues: readonly RequirementId[],
): CredentialIssue[] {
  return credentialIssues(status).filter((i) => {
    const same = SAME_AS[i.id]
    return !same || !requirementIssues.includes(same)
  })
}

export function health(input: {
  /** Ids of the requirements that need attention. */
  requirementIssues: readonly RequirementId[]
  requirementsError: boolean
  credentials: CredentialsStatus | null
  credentialsError: boolean
}): Health {
  const reqCount = input.requirementIssues.length
  const creds = extraCredentialIssues(
    input.credentials,
    input.requirementIssues,
  )
  const count = reqCount + creds.length
  const href =
    reqCount === 0 && creds.length > 0
      ? "#/settings/credentials"
      : "#/settings/computer"

  if (count > 0) {
    const label = count === 1 ? "1 issue" : `${count} issues`
    const where =
      reqCount > 0 && creds.length > 0
        ? "on this computer and in your sign-ins"
        : creds.length > 0
          ? "in your sign-ins"
          : "on this computer"
    return {
      kind: "issues",
      count,
      label,
      title: `${label} ${where}. Open Settings to fix.`,
      href,
    }
  }
  // Never claim "Ready" without a result.
  if (input.requirementsError)
    return {
      kind: "unknown",
      count,
      label: "Not checked",
      title: "This computer could not be checked. Open Settings for details.",
      href: "#/settings/computer",
    }
  if (input.credentialsError)
    return {
      kind: "unknown",
      count,
      label: "Not checked",
      title: "Your sign-ins could not be checked. Open Settings for details.",
      href: "#/settings/credentials",
    }
  if (credentialsPending(input.credentials))
    return {
      kind: "checking",
      count,
      label: "Checking…",
      title: "Checking your sign-ins.",
      href: "#/settings/credentials",
    }
  return {
    kind: "ready",
    count,
    label: "Ready",
    title: "This computer and your sign-ins are ready",
    href: "#/settings/computer",
  }
}
