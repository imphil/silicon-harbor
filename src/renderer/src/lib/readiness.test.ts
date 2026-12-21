import { describe, expect, it } from "vitest"
import type { CredentialsStatus, IbmCloudCredential } from "$shared/api"
import {
  credentialIssues,
  credentialsPending,
  extraCredentialIssues,
  health,
} from "./readiness"

const checkedAt = "2026-12-14T10:00:00.000Z"

function signedIn(): CredentialsStatus {
  return {
    github: {
      host: "github.ibm.com",
      state: "ok",
      detail: "Signed in.",
      checkedAt,
    },
    artifactory: {
      url: "https://na.artifactory.swg-devops.com",
      state: "ok",
      detail: "Signed in.",
      checkedAt,
    },
    ibmCloud: { registry: "icr.io", state: "ok", detail: "Signed in." },
    claudeCode: {
      url: "https://ete-litellm.ai-models.vpc-int.res.ibm.com/ui/api-keys/?create=true",
      state: "ok",
      detail: "Your key works.",
      checkedAt,
    },
  }
}

function withIbmCloud(
  state: IbmCloudCredential["state"],
  detail: string,
  checked = true,
): CredentialsStatus {
  const s = signedIn()
  s.ibmCloud = {
    registry: "icr.io",
    state,
    detail,
    ...(checked ? { checkedAt } : {}),
  }
  return s
}

const ibmCloudSignedOut = () => withIbmCloud("signed-out", "Not signed in.")

const input: Parameters<typeof health>[0] = {
  requirementIssues: [],
  requirementsError: false,
  credentials: withIbmCloud("ok", "Signed in."),
  credentialsError: false,
}

describe("credentialIssues", () => {
  it("lists nothing when signed in everywhere", () => {
    expect(credentialIssues(input.credentials)).toEqual([])
    expect(credentialsPending(input.credentials)).toBe(false)
  })

  it("lists a missing IBM Cloud sign-in", () => {
    expect(credentialIssues(ibmCloudSignedOut())).toEqual([
      {
        id: "ibmCloud",
        title: "IBM Cloud",
        state: "missing",
        detail: "Not signed in.",
      },
    ])
  })

  it("treats a sign-in not checked yet as pending, not as an issue", () => {
    const s = withIbmCloud("unknown", "Not checked yet.", false)
    expect(credentialIssues(s)).toEqual([])
    expect(credentialsPending(s)).toBe(true)
  })

  it("treats a sign-in waiting in the browser as pending", () => {
    const s = withIbmCloud("ok", "Signed in.")
    s.github = { ...s.github, state: "signed-out", signIn: { code: "WDJB" } }
    expect(credentialIssues(s)).toEqual([])
    expect(credentialsPending(s)).toBe(true)
  })

  it("is pending before the first answer", () => {
    expect(credentialIssues(null)).toEqual([])
    expect(credentialsPending(null)).toBe(true)
  })
})

describe("Claude Code", () => {
  it("is optional: no key is no issue, a key LiteLLM rejects is", () => {
    const s = signedIn()
    s.claudeCode = { ...s.claudeCode, state: "missing", detail: "No key." }
    expect(credentialIssues(s)).toEqual([])
    expect(credentialsPending(s)).toBe(false)
    s.claudeCode = { ...s.claudeCode, state: "invalid", detail: "Rejected." }
    expect(credentialIssues(s)).toEqual([
      {
        id: "claudeCode",
        title: "Claude Code",
        state: "warn",
        detail: "Rejected.",
      },
    ])
  })
})

describe("extraCredentialIssues", () => {
  it("leaves out a sign-in that This computer already reports", () => {
    const s = withIbmCloud("ok", "Signed in.")
    s.github = { ...s.github, state: "signed-out", detail: "Not signed in." }
    expect(extraCredentialIssues(s, ["git-credentials"])).toEqual([])
    expect(extraCredentialIssues(s, ["xquartz"])).toHaveLength(1)
  })
})

describe("health", () => {
  it("is ready only when This computer and the sign-ins are", () => {
    expect(health(input)).toMatchObject({
      kind: "ready",
      label: "Ready",
      href: "#/settings/computer",
    })
  })

  it("counts a missing sign-in and leads to Credentials", () => {
    const h = health({ ...input, credentials: ibmCloudSignedOut() })
    expect(h).toMatchObject({
      kind: "issues",
      count: 1,
      label: "1 issue",
      href: "#/settings/credentials",
    })
  })

  it("leads to This computer first when both have issues", () => {
    const h = health({
      ...input,
      requirementIssues: ["xquartz"],
      credentials: ibmCloudSignedOut(),
    })
    expect(h).toMatchObject({
      kind: "issues",
      count: 2,
      href: "#/settings/computer",
    })
  })

  it("counts a missing helper once", () => {
    const h = health({
      ...input,
      requirementIssues: ["credential-helper"],
      credentials: withIbmCloud("no-helper", "Not installed."),
    })
    expect(h).toMatchObject({ count: 1, href: "#/settings/computer" })
  })

  it("never claims Ready without a result", () => {
    expect(health({ ...input, credentials: null }).kind).toBe("checking")
    expect(
      health({ ...input, credentials: null, credentialsError: true }),
    ).toMatchObject({ kind: "unknown", href: "#/settings/credentials" })
    expect(health({ ...input, requirementsError: true })).toMatchObject({
      kind: "unknown",
      href: "#/settings/computer",
    })
  })
})
