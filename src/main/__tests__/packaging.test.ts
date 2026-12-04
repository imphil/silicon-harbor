import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"

/**
 * Packages under "dependencies" stay external (electron-vite) and are copied
 * into app.asar by electron-builder, which leaves out peer dependencies: the
 * packaged app then fails at startup with ERR_MODULE_NOT_FOUND, while dev
 * builds and tests work. A package that needs peers or brings its own
 * dependency tree belongs in devDependencies, so that Vite bundles it.
 */
describe("packaging", () => {
  const require = createRequire(import.meta.url)
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
    dependencies?: Record<string, string>
  }

  it("keeps only self-contained packages external", () => {
    const offenders = Object.keys(pkg.dependencies ?? {}).flatMap((name) => {
      const dep = require(`${name}/package.json`) as {
        dependencies?: Record<string, string>
        peerDependencies?: Record<string, string>
      }
      const needs = [
        ...Object.keys(dep.dependencies ?? {}),
        ...Object.keys(dep.peerDependencies ?? {}),
      ]
      return needs.length > 0 ? [`${name} needs ${needs.join(", ")}`] : []
    })
    expect(offenders).toEqual([])
  })
})
