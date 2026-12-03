/**
 * The interception CA of this installation (docs/developer/credential-sidecar-plan.md).
 *
 * Two levels, all EC P-256:
 * - the root, which containers trust (/run/secrets/SILICON_HARBOR_CA). Its
 *   key signs the intermediate once and is then dropped: it is never stored.
 * - the intermediate, name-constrained to the intercepted hosts (and no IP
 *   addresses). It issues the sidecars' host certificate; its key stays in
 *   Devsy's secret store on this computer. Java ignores name constraints on
 *   a root but enforces them on an intermediate, hence the two levels.
 *
 * Node can create keys and signatures but not certificates; the ASN.1
 * structures come from @peculiar/asn1-x509.
 */

import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto"
import { AsnConvert, OctetString } from "@peculiar/asn1-schema"
import {
  AlgorithmIdentifier,
  AttributeTypeAndValue,
  AttributeValue,
  AuthorityKeyIdentifier,
  BasicConstraints,
  Certificate,
  ExtendedKeyUsage,
  Extension,
  Extensions,
  GeneralName,
  GeneralSubtree,
  GeneralSubtrees,
  id_ce_authorityKeyIdentifier,
  id_ce_basicConstraints,
  id_ce_extKeyUsage,
  id_ce_keyUsage,
  id_ce_nameConstraints,
  id_ce_subjectAltName,
  id_ce_subjectKeyIdentifier,
  id_kp_serverAuth,
  KeyIdentifier,
  KeyUsage,
  KeyUsageFlags,
  Name,
  NameConstraints,
  RelativeDistinguishedName,
  SubjectAlternativeName,
  SubjectKeyIdentifier,
  SubjectPublicKeyInfo,
  TBSCertificate,
  Validity,
  Version,
} from "@peculiar/asn1-x509"

const DAY_MS = 24 * 60 * 60 * 1000

/** Root and intermediate: long, because a new root needs an `up` of every environment. */
export const CA_LIFETIME_DAYS = 3650
/** Make a new CA when the intermediate has less than this left. */
export const CA_RENEW_BEFORE_DAYS = 365
export const HOST_LIFETIME_DAYS = 90
/** Issue a new host certificate when less than this is left. */
export const HOST_RENEW_BEFORE_DAYS = 30
/** Certificates start a little in the past: clocks in VMs lag. */
const BACKDATE_MS = 60 * 60 * 1000

const ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2"
const COMMON_NAME = "2.5.4.3"
const ORGANIZATION = "2.5.4.10"

/** What Devsy's secret store keeps of the CA (the root's key is not part of it). */
export interface CaMaterial {
  /** PEM; mounted into containers. */
  root: string
  /** PEM; sent with every host certificate. */
  intermediate: string
  /** PKCS#8 PEM of the intermediate's key. */
  intermediateKey: string
  /** The hosts the intermediate may vouch for, sorted. */
  hosts: string[]
}

/** A certificate for the sidecar: chain (leaf, then intermediate) and key. */
export interface HostCertificate {
  certificate: string
  key: string
  hosts: string[]
}

function newKey(): { privateKey: KeyObject; publicKey: KeyObject } {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" })
}

function spki(key: KeyObject): SubjectPublicKeyInfo {
  return AsnConvert.parse(
    key.export({ type: "spki", format: "der" }),
    SubjectPublicKeyInfo,
  )
}

/** RFC 5280 method 1: SHA-1 of the public key bits. */
function keyId(info: SubjectPublicKeyInfo): ArrayBuffer {
  const digest = createHash("sha1")
    .update(new Uint8Array(info.subjectPublicKey))
    .digest()
  return digest.buffer.slice(
    digest.byteOffset,
    digest.byteOffset + digest.byteLength,
  ) as ArrayBuffer
}

function name(commonName: string): Name {
  const attr = (type: string, value: string) =>
    new RelativeDistinguishedName([
      new AttributeTypeAndValue({
        type,
        value: new AttributeValue({ utf8String: value }),
      }),
    ])
  return new Name([
    attr(ORGANIZATION, "Silicon Harbor"),
    attr(COMMON_NAME, commonName),
  ])
}

function extension(id: string, critical: boolean, value: unknown): Extension {
  return new Extension({
    extnID: id,
    critical,
    extnValue: new OctetString(AsnConvert.serialize(value)),
  })
}

function serial(): ArrayBuffer {
  const bytes = randomBytes(16)
  bytes[0] = (bytes[0] ?? 0) & 0x7f // positive
  bytes[0] = (bytes[0] ?? 0) | 0x01 // and without a leading zero byte
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + 16,
  ) as ArrayBuffer
}

interface IssueParams {
  subject: Name
  subjectKey: KeyObject
  issuer: Name
  issuerKey: KeyObject
  issuerKeyId?: ArrayBuffer
  notBefore: Date
  notAfter: Date
  extensions: Extension[]
}

function issue(p: IssueParams): string {
  const info = spki(p.subjectKey)
  const algorithm = new AlgorithmIdentifier({ algorithm: ECDSA_WITH_SHA256 })
  const extensions = [
    ...p.extensions,
    extension(
      id_ce_subjectKeyIdentifier,
      false,
      new SubjectKeyIdentifier(keyId(info)),
    ),
  ]
  if (p.issuerKeyId)
    extensions.push(
      extension(
        id_ce_authorityKeyIdentifier,
        false,
        new AuthorityKeyIdentifier({
          keyIdentifier: new KeyIdentifier(p.issuerKeyId),
        }),
      ),
    )
  const tbs = new TBSCertificate({
    version: Version.v3,
    serialNumber: serial(),
    signature: algorithm,
    issuer: p.issuer,
    validity: new Validity({ notBefore: p.notBefore, notAfter: p.notAfter }),
    subject: p.subject,
    subjectPublicKeyInfo: info,
    extensions: new Extensions(extensions),
  })
  const tbsDer = Buffer.from(AsnConvert.serialize(tbs))
  const signature = sign("sha256", tbsDer, p.issuerKey) // DER ECDSA-Sig-Value
  const certificate = new Certificate({
    tbsCertificate: tbs,
    signatureAlgorithm: algorithm,
    signatureValue: signature.buffer.slice(
      signature.byteOffset,
      signature.byteOffset + signature.byteLength,
    ) as ArrayBuffer,
  })
  return pem("CERTIFICATE", Buffer.from(AsnConvert.serialize(certificate)))
}

function pem(label: string, der: Buffer): string {
  const body = der.toString("base64").replace(/.{1,64}/g, "$&\n")
  return `-----BEGIN ${label}-----\n${body}-----END ${label}-----\n`
}

function caExtensions(hosts: string[], pathLength?: number): Extension[] {
  const subtrees = (names: GeneralName[]) =>
    new GeneralSubtrees(names.map((base) => new GeneralSubtree({ base })))
  return [
    extension(
      id_ce_basicConstraints,
      true,
      new BasicConstraints({
        cA: true,
        ...(pathLength !== undefined ? { pathLenConstraint: pathLength } : {}),
      }),
    ),
    extension(
      id_ce_keyUsage,
      true,
      new KeyUsage(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign),
    ),
    extension(
      id_ce_nameConstraints,
      true,
      new NameConstraints({
        permittedSubtrees: subtrees(
          hosts.map((dNSName) => new GeneralName({ dNSName })),
        ),
        // Without these, a DNS-only constraint leaves IP addresses open.
        excludedSubtrees: subtrees([
          new GeneralName({ iPAddress: "0.0.0.0/0" }),
          new GeneralName({ iPAddress: "::/0" }),
        ]),
      }),
    ),
  ]
}

/** Creates a new CA for `hosts`; the root's key exists only during this call. */
export function createCa(hosts: string[], now: Date): CaMaterial {
  const sorted = [...hosts].sort()
  const notBefore = new Date(now.getTime() - BACKDATE_MS)
  const notAfter = new Date(now.getTime() + CA_LIFETIME_DAYS * DAY_MS)
  const root = newKey()
  const rootName = name("Silicon Harbor credential sidecar root")
  const rootPem = issue({
    subject: rootName,
    subjectKey: root.publicKey,
    issuer: rootName,
    issuerKey: root.privateKey,
    notBefore,
    notAfter,
    extensions: caExtensions(sorted),
  })
  const intermediate = newKey()
  const intermediatePem = issue({
    subject: name("Silicon Harbor credential sidecar"),
    subjectKey: intermediate.publicKey,
    issuer: rootName,
    issuerKey: root.privateKey,
    issuerKeyId: keyId(spki(root.publicKey)),
    notBefore,
    notAfter,
    extensions: caExtensions(sorted, 0),
  })
  return {
    root: rootPem,
    intermediate: intermediatePem,
    intermediateKey: intermediate.privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString(),
    hosts: sorted,
  }
}

/** Issues the sidecar's certificate for `hosts` (all within the CA's). */
export function issueHostCertificate(
  ca: CaMaterial,
  hosts: string[],
  now: Date,
): HostCertificate {
  const outside = hosts.filter((h) => !ca.hosts.includes(h))
  if (outside.length > 0)
    throw new Error(`The CA does not cover ${outside.join(", ")}.`)
  const issuerCert = new X509Certificate(ca.intermediate)
  const issuerKey = createPrivateKey(ca.intermediateKey)
  const leaf = newKey()
  const issuerInfo = AsnConvert.parse(issuerCert.raw, Certificate)
  const notAfter = new Date(
    Math.min(
      now.getTime() + HOST_LIFETIME_DAYS * DAY_MS,
      new Date(issuerCert.validTo).getTime(),
    ),
  )
  const certificate = issue({
    subject: name(hosts[0] ?? "sidecar"),
    subjectKey: leaf.publicKey,
    issuer: issuerInfo.tbsCertificate.subject,
    issuerKey,
    issuerKeyId: keyId(issuerInfo.tbsCertificate.subjectPublicKeyInfo),
    notBefore: new Date(now.getTime() - BACKDATE_MS),
    notAfter,
    extensions: [
      extension(
        id_ce_basicConstraints,
        true,
        new BasicConstraints({ cA: false }),
      ),
      extension(
        id_ce_keyUsage,
        true,
        new KeyUsage(KeyUsageFlags.digitalSignature),
      ),
      extension(
        id_ce_extKeyUsage,
        false,
        new ExtendedKeyUsage([id_kp_serverAuth]),
      ),
      extension(
        id_ce_subjectAltName,
        false,
        new SubjectAlternativeName(
          hosts.map((dNSName) => new GeneralName({ dNSName })),
        ),
      ),
    ],
  })
  return {
    certificate: certificate + ca.intermediate,
    key: leaf.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    hosts: [...hosts],
  }
}

/** When a PEM certificate (the first in a chain) expires. */
export function expiresAt(pemText: string): Date {
  return new Date(new X509Certificate(pemText).validTo)
}

/** True when the CA must be replaced: other hosts, or close to its end. */
export function caNeedsRenewal(
  ca: CaMaterial | undefined,
  hosts: string[],
  now: Date,
): boolean {
  if (!ca) return true
  const wanted = [...hosts].sort()
  if (wanted.join(",") !== ca.hosts.join(",")) return true
  try {
    return (
      expiresAt(ca.intermediate).getTime() - now.getTime() <
      CA_RENEW_BEFORE_DAYS * DAY_MS
    )
  } catch {
    return true
  }
}

/** True when the host certificate must be re-issued. */
export function hostNeedsRenewal(
  cert: HostCertificate | undefined,
  ca: CaMaterial,
  hosts: string[],
  now: Date,
): boolean {
  if (!cert) return true
  if ([...hosts].sort().join(",") !== [...cert.hosts].sort().join(","))
    return true
  // Issued by an older CA: its chain ends in the old intermediate.
  if (!cert.certificate.endsWith(ca.intermediate)) return true
  try {
    return (
      expiresAt(cert.certificate).getTime() - now.getTime() <
      HOST_RENEW_BEFORE_DAYS * DAY_MS
    )
  } catch {
    return true
  }
}
