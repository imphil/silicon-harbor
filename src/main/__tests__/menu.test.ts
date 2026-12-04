import { describe, expect, it } from "vitest"
import { applicationMenu } from "../menu"

describe("application menu", () => {
  it("is absent on Windows and Linux", () => {
    expect(applicationMenu("win32")).toBeNull()
    expect(applicationMenu("linux")).toBeNull()
  })

  it("keeps Quit, Edit and Window on macOS", () => {
    expect(applicationMenu("darwin")?.map((item) => item.role)).toEqual([
      "appMenu",
      "editMenu",
      "windowMenu",
    ])
  })
})
