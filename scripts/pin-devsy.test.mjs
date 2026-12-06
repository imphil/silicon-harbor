import { describe, expect, it } from "vitest"
import { addForkRow, pinFromRelease, releaseApiUrl } from "./pin-devsy.mjs"

const PIN = {
  version: "v1.27.1-phw.1",
  baseUrl: "https://github.com/imphil/devsy/releases/download",
  binaries: {
    "mac-arm64": { asset: "devsy-darwin-arm64", sha256: "old" },
    "win-x64": { asset: "devsy-windows-amd64.exe", sha256: "old" },
  },
}
const A = "a".repeat(64)
const B = "b".repeat(64)

describe("pin-devsy", () => {
  it("finds the release in the API of the pinned repository", () => {
    expect(releaseApiUrl(PIN.baseUrl, "v1.27.1-phw.2")).toBe(
      "https://api.github.com/repos/imphil/devsy/releases/tags/v1.27.1-phw.2",
    )
    expect(() => releaseApiUrl("https://example.com/x", "v1")).toThrow()
  })

  it("takes version and checksums from the release", () => {
    const release = {
      assets: [
        { name: "devsy-darwin-arm64", digest: `sha256:${A}` },
        { name: "devsy-windows-amd64.exe", digest: `sha256:${B}` },
        { name: "devsy-linux-arm64", digest: `sha256:${A}` },
      ],
    }
    expect(pinFromRelease(PIN, "v1.27.1-phw.2", release)).toEqual({
      ...PIN,
      version: "v1.27.1-phw.2",
      binaries: {
        "mac-arm64": { asset: "devsy-darwin-arm64", sha256: A },
        "win-x64": { asset: "devsy-windows-amd64.exe", sha256: B },
      },
    })
  })

  it("names every binary the release doesn't have yet", () => {
    const release = {
      assets: [{ name: "devsy-windows-amd64.exe", digest: null }],
    }
    expect(() => pinFromRelease(PIN, "v1.27.1-phw.2", release)).toThrow(
      "release v1.27.1-phw.2 has no devsy-darwin-arm64, devsy-windows-amd64.exe yet",
    )
  })

  it("adds a row to the release table, once", () => {
    const doc = [
      "| In | Change |",
      "| -- | ------ |",
      "| phw.9 | nine |",
      "| phw.10 | ten |",
      "",
      "## Making a release",
    ].join("\n")
    const next = addForkRow(doc, "v1.27.1-phw.11", "eleven")
    expect(next.split("\n")[4]).toBe("| phw.11 | eleven |")
    expect(() => addForkRow(next, "v1.27.1-phw.11", "again")).toThrow()
  })
})
