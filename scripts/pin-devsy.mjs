#!/usr/bin/env node
/**
 * Pins a release of the Devsy fork: writes its version and the SHA-256 of
 * each CLI binary into resources/devsy/devsy.json, taken from the digests
 * GitHub shows for the release's assets.
 *
 *   node scripts/pin-devsy.mjs v1.27.1-phw.15 --note "What the release adds"
 *   node scripts/pin-devsy.mjs v1.27.1-phw.15-rc1     # a test build in CI
 *
 * --note adds the release to the table in docs/developer/devsy/fork.md (run
 * `npm run format` afterwards to align it). Uses GITHUB_TOKEN or GH_TOKEN
 * when set (higher rate limit).
 */
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PIN = join(ROOT, "resources", "devsy", "devsy.json")
const FORK_DOC = join(ROOT, "docs", "developer", "devsy", "fork.md")

/** "https://github.com/<owner>/<repo>/releases/download" → its API URL. */
export function releaseApiUrl(baseUrl, tag) {
  const m =
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/?$/.exec(
      baseUrl,
    )
  if (!m) throw new Error(`baseUrl is not a GitHub release URL: ${baseUrl}`)
  return `https://api.github.com/repos/${m[1]}/${m[2]}/releases/tags/${encodeURIComponent(tag)}`
}

/**
 * The pin for `tag`, from the GitHub API's release object. Throws when a
 * pinned binary is missing or has no digest yet, naming every one of them.
 */
export function pinFromRelease(pin, tag, release) {
  const assets = new Map((release.assets ?? []).map((a) => [a.name, a]))
  const binaries = {}
  const missing = []
  for (const [target, entry] of Object.entries(pin.binaries)) {
    const digest = assets.get(entry.asset)?.digest ?? ""
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(digest)?.[1]
    if (!sha256) missing.push(entry.asset)
    else binaries[target] = { ...entry, sha256 }
  }
  if (missing.length > 0) {
    throw new Error(
      `release ${tag} has no ${missing.join(", ")} yet (is its build still running?)`,
    )
  }
  return { ...pin, version: tag, binaries }
}

/** fork.md with a row for `tag` after the last release row. */
export function addForkRow(doc, tag, note) {
  const label = tag.replace(/^v[0-9.]+-/, "")
  const lines = doc.split("\n")
  const last = lines.findLastIndex((l) => /^\| phw\.\d+ /.test(l))
  if (last === -1) throw new Error("no release table in fork.md")
  if (lines.some((l) => l.startsWith(`| ${label} `)))
    throw new Error(`fork.md has a row for ${label} already`)
  lines.splice(last + 1, 0, `| ${label} | ${note} |`)
  return lines.join("\n")
}

async function main(argv) {
  const tag = argv[0]
  if (!tag || tag.startsWith("-"))
    throw new Error('usage: pin-devsy.mjs <tag> [--note "…"]')
  const i = argv.indexOf("--note")
  const note = i === -1 ? undefined : argv[i + 1]
  if (i !== -1 && !note) throw new Error("--note needs a text")

  const pin = JSON.parse(readFileSync(PIN, "utf8"))
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  const url = releaseApiUrl(pin.baseUrl, tag)
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  const next = pinFromRelease(pin, tag, await res.json())
  writeFileSync(PIN, `${JSON.stringify(next, null, 2)}\n`)
  console.log(`pin-devsy: ${PIN} → ${tag}`)
  for (const [target, { sha256 }] of Object.entries(next.binaries))
    console.log(`  ${target} ${sha256}`)
  if (note) {
    writeFileSync(
      FORK_DOC,
      addForkRow(readFileSync(FORK_DOC, "utf8"), tag, note),
    )
    console.log(`pin-devsy: added ${tag} to ${FORK_DOC}; run npm run format`)
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`pin-devsy: ${error.message}`)
    process.exit(1)
  })
}
