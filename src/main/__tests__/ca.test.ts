// @vitest-environment node
import { execFileSync } from "node:child_process"
import { createPublicKey, X509Certificate } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  type CaMaterial,
  caNeedsRenewal,
  createCa,
  expiresAt,
  HOST_LIFETIME_DAYS,
  hostNeedsRenewal,
  issueHostCertificate,
} from "../credentials/ca"

const HOSTS = [
  "github.ibm.com",
  "eu.artifactory.swg-devops.com",
  "na.artifactory.swg-devops.com",
]
const NOW = new Date("2026-12-01T00:00:00Z")
const DAY_MS = 24 * 60 * 60 * 1000

function certs(chain: string): X509Certificate[] {
  return (
    chain.match(
      /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----\n/g,
    ) ?? []
  ).map((pem) => new X509Certificate(pem))
}

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

/** `openssl x509 -text` of a PEM certificate. */
function text(pem: string): string {
  return execFileSync("openssl", ["x509", "-noout", "-text"], {
    input: pem,
  }).toString()
}

describe("CA", () => {
  const ca = createCa(HOSTS, NOW)

  it("has a self-signed root and an intermediate the root signed", () => {
    const root = new X509Certificate(ca.root)
    const intermediate = new X509Certificate(ca.intermediate)
    expect(root.ca).toBe(true)
    expect(intermediate.ca).toBe(true)
    expect(root.verify(root.publicKey)).toBe(true)
    expect(intermediate.verify(root.publicKey)).toBe(true)
    expect(intermediate.checkIssued(root)).toBe(true)
    expect(ca.hosts).toEqual([...HOSTS].sort())
    // The root's key is gone: only the intermediate's is kept, and it matches.
    expect(
      createPublicKey(ca.intermediateKey).export({ format: "jwk" }),
    ).toEqual(intermediate.publicKey.export({ format: "jwk" }))
    expect(expiresAt(ca.root).getTime()).toBeGreaterThan(
      NOW.getTime() + 3000 * DAY_MS,
    )
  })

  it("issues one host certificate for all hosts, sent with the intermediate", () => {
    const host = issueHostCertificate(ca, HOSTS, NOW)
    const [leaf, intermediate, extra] = certs(host.certificate)
    expect(extra).toBeUndefined()
    expect(
      intermediate?.raw.equals(new X509Certificate(ca.intermediate).raw),
    ).toBe(true)
    expect(leaf?.ca).toBe(false)
    expect(leaf?.verify(new X509Certificate(ca.intermediate).publicKey)).toBe(
      true,
    )
    for (const h of HOSTS) expect(leaf?.checkHost(h)).toBe(h)
    expect(leaf?.checkHost("other.example.com")).toBeUndefined()
    expect(createPublicKey(host.key).export({ format: "jwk" })).toEqual(
      leaf?.publicKey.export({ format: "jwk" }),
    )
    expect(expiresAt(host.certificate).getTime() - NOW.getTime()).toBe(
      HOST_LIFETIME_DAYS * DAY_MS,
    )
  })

  it("refuses hosts outside the CA", () => {
    expect(() => issueHostCertificate(ca, ["evil.example.com"], NOW)).toThrow(
      "does not cover evil.example.com",
    )
  })

  it.runIf(hasOpenssl())(
    "carries the extensions the spike verified (OpenSSL)",
    () => {
      const intermediate = text(ca.intermediate)
      expect(intermediate).toMatch(
        /Basic Constraints: critical\s+CA:TRUE, pathlen:0/,
      )
      expect(intermediate).toMatch(
        /Key Usage: critical\s+Certificate Sign, CRL Sign/,
      )
      expect(intermediate).toMatch(/Name Constraints: critical/)
      for (const h of HOSTS) expect(intermediate).toContain(`DNS:${h}`)
      expect(intermediate).toMatch(
        /Excluded:\s+IP:0\.0\.0\.0\/0\.0\.0\.0\s+IP:0:0:0:0:0:0:0:0\/0:0:0:0:0:0:0:0/,
      )
      expect(intermediate).toContain("Authority Key Identifier")
      const root = text(ca.root)
      expect(root).toMatch(/Basic Constraints: critical\s+CA:TRUE\n/)
      expect(root).toMatch(/Name Constraints: critical/)
      const leaf = text(issueHostCertificate(ca, HOSTS, NOW).certificate)
      expect(leaf).toMatch(/Basic Constraints: critical\s+CA:FALSE/)
      expect(leaf).toMatch(/Key Usage: critical\s+Digital Signature/)
      expect(leaf).toContain("TLS Web Server Authentication")
    },
  )

  it.runIf(hasOpenssl())(
    "verifies with OpenSSL, which enforces the name constraints",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "sh-ca-"))
      try {
        const real = createCa(HOSTS, new Date())
        writeFileSync(join(dir, "root.pem"), real.root)
        writeFileSync(
          join(dir, "chain.pem"),
          issueHostCertificate(real, HOSTS, new Date()).certificate,
        )
        const verify = (file: string) =>
          execFileSync(
            "openssl",
            [
              "verify",
              "-CAfile",
              join(dir, "root.pem"),
              "-untrusted",
              join(dir, "chain.pem"),
              file,
            ],
            { stdio: "pipe" },
          ).toString()
        expect(verify(join(dir, "chain.pem"))).toContain("OK")
        // What a leaked intermediate key could try: another host.
        const rogue = issueHostCertificate(
          { ...real, hosts: ["rogue.example.com"] },
          ["rogue.example.com"],
          new Date(),
        )
        writeFileSync(join(dir, "rogue.pem"), rogue.certificate)
        expect(() => verify(join(dir, "rogue.pem"))).toThrow(
          /permitted subtree violation/,
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

describe("renewal", () => {
  const ca = createCa(HOSTS, NOW)

  it("renews the CA when the hosts change or it nears its end", () => {
    expect(caNeedsRenewal(undefined, HOSTS, NOW)).toBe(true)
    expect(caNeedsRenewal(ca, [...HOSTS].reverse(), NOW)).toBe(false)
    expect(caNeedsRenewal(ca, HOSTS.slice(1), NOW)).toBe(true)
    expect(
      caNeedsRenewal(ca, HOSTS, new Date(NOW.getTime() + 3400 * DAY_MS)),
    ).toBe(true)
  })

  it("re-issues a host certificate near its end or from an older CA", () => {
    const host = issueHostCertificate(ca, HOSTS, NOW)
    expect(
      hostNeedsRenewal(host, ca, HOSTS, new Date(NOW.getTime() + 59 * DAY_MS)),
    ).toBe(false)
    expect(
      hostNeedsRenewal(host, ca, HOSTS, new Date(NOW.getTime() + 61 * DAY_MS)),
    ).toBe(true)
    expect(hostNeedsRenewal(host, ca, HOSTS.slice(1), NOW)).toBe(true)
    const newer: CaMaterial = createCa(HOSTS, NOW)
    expect(hostNeedsRenewal(host, newer, HOSTS, NOW)).toBe(true)
  })
})

/**
 * Opt-in: writes a CA, host certificate and a rogue certificate in the
 * layout of the spike (docs/developer/spikes/credential-sidecar/lib.sh,
 * SH_CA_DIR), so the spike's clients check what Silicon Harbor makes.
 *
 *   SH_CA_OUT=<dir> npx vitest run src/main/__tests__/ca.test.ts
 */
describe.runIf(process.env.SH_CA_OUT)("export for the spike", () => {
  it("writes the files", () => {
    const out = process.env.SH_CA_OUT as string
    const hosts = [...HOSTS, "git.devsy.test"]
    const real = createCa(hosts, new Date())
    const host = issueHostCertificate(real, hosts, new Date())
    const rogue = issueHostCertificate(
      { ...real, hosts: ["rogue.example.com"] },
      ["rogue.example.com"],
      new Date(),
    )
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, "sh-ca.crt"), real.root)
    writeFileSync(join(out, "intercept.crt"), host.certificate)
    writeFileSync(join(out, "intercept.key"), host.key)
    writeFileSync(join(out, "rogue.crt"), rogue.certificate)
    writeFileSync(join(out, "rogue.key"), rogue.key)
  })
})
