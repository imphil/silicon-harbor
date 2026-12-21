// @vitest-environment node
import { describe, expect, it } from "vitest"
import { loginFromHostsYml } from "../credentials/github"
import {
  ARTIFACTORY_PLACEHOLDER,
  GITHUB_PLACEHOLDER,
} from "../credentials/placeholders"
import {
  headerValue,
  hostnameFor,
  INTERCEPTED_HOSTS,
  PROVIDERS,
  proxySecret,
  secretKey,
  workspaceIdOf,
} from "../credentials/proxy-config"

/** Devsy's rules (pkg/credentialproxy/config.go, pkg/secrets/store.go). */
const DEVSY_PLACEHOLDER = /^[A-Za-z0-9._~+/=-]{8,}$/
const DEVSY_SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const DEVSY_HOSTNAME =
  /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/

describe("placeholders", () => {
  it("are what Devsy accepts, and never change", () => {
    expect(GITHUB_PLACEHOLDER).toBe("sh_placeholder_github_ibm_com")
    for (const p of PROVIDERS) expect(p.placeholder).toMatch(DEVSY_PLACEHOLDER)
  })

  it("makes Artifactory's a JWT without expiry, the placeholder as signature", () => {
    const [header, claims, signature] = ARTIFACTORY_PLACEHOLDER.split(".")
    const decode = (part = "") =>
      JSON.parse(Buffer.from(part, "base64url").toString()) as Record<
        string,
        unknown
      >
    expect(decode(header)).toEqual({
      typ: "JWT",
      alg: "RS256",
      kid: "silicon-harbor-placeholder",
    })
    expect(decode(claims)).toMatchObject({
      iss: "silicon-harbor",
      jti: "silicon-harbor-placeholder",
    })
    expect(decode(claims).exp).toBeUndefined()
    expect(signature).toBe("sh_placeholder_artifactory_swg_devops_com")
  })
})

describe("proxy configuration", () => {
  it("intercepts github.ibm.com, both Artifactory hosts and IBM's LiteLLM", () => {
    expect(INTERCEPTED_HOSTS).toEqual([
      "github.ibm.com",
      "eu.artifactory.swg-devops.com",
      "na.artifactory.swg-devops.com",
      "ete-litellm.ai-models.vpc-int.res.ibm.com",
    ])
  })

  it("names an environment's secrets unambiguously, and back", () => {
    expect(secretKey("my-env-2")).toBe("MY_ENV_2")
    expect(workspaceIdOf("MY_ENV_2")).toBe("my-env-2")
    expect(proxySecret("a-b")).toBe("SH_PROXY_WS_A_B")
    expect(proxySecret("x".repeat(48))).toMatch(DEVSY_SECRET_NAME)
  })

  it("gives each environment a host name in ibm.com within Linux's 64 bytes", () => {
    expect(hostnameFor("core-rtl")).toBe("core-rtl.silicon-harbor.ibm.com")
    const long = hostnameFor(`${"a".repeat(40)}-b-cdefgh`)
    expect(long.length).toBeLessThanOrEqual(64)
    expect(long).toMatch(DEVSY_HOSTNAME)
    expect(long.endsWith(".silicon-harbor.ibm.com")).toBe(true)
    // Shortened at a dash: no label may end in one.
    expect(hostnameFor(`${"a".repeat(40)}-zzzz`)).toBe(
      `${"a".repeat(40)}.silicon-harbor.ibm.com`,
    )
  })

  it("forms Bearer and Basic headers", () => {
    expect(headerValue({ scheme: "bearer" }, "tok", "u")).toBe("Bearer tok")
    expect(headerValue({ scheme: "basic" }, "tok", "u")).toBe(
      `Basic ${Buffer.from("u:tok").toString("base64")}`,
    )
  })
})

describe("gh's hosts.yml", () => {
  it("reads the login of github.ibm.com, not of another host", () => {
    const text = [
      "github.com:",
      "    user: someone",
      "github.ibm.com:",
      "    users:",
      "        dev:",
      "    git_protocol: https",
      "    user: dev",
      "",
    ].join("\n")
    expect(loginFromHostsYml(text)).toBe("dev")
    expect(
      loginFromHostsYml("github.com:\n    user: someone\n"),
    ).toBeUndefined()
    expect(loginFromHostsYml('github.ibm.com:\r\n    user: "q-dev"\r\n')).toBe(
      "q-dev",
    )
  })
})
