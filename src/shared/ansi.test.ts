import { describe, expect, it } from "vitest"
import { cssColour, cssOf, keepColours, parseAnsi, stripAnsi } from "./ansi"

const E = "\x1b"

describe("ansi", () => {
  it("strips every escape sequence", () => {
    expect(stripAnsi(`${E}[1;32mok${E}[0m done`)).toBe("ok done")
    expect(stripAnsi(`${E}[2K${E}[1Gline`)).toBe("line")
    expect(stripAnsi(`${E}]0;title${E}\\text${E}]8;;url\x07link`)).toBe(
      "textlink",
    )
    expect(stripAnsi(`${E}(Bplain${E}`)).toBe("plain")
  })

  it("keeps colours but drops cursor movement and titles", () => {
    expect(keepColours(`${E}[2K${E}[31merr${E}[0m${E}]0;t\x07`)).toBe(
      `${E}[31merr${E}[0m`,
    )
  })

  it("splits text into styled runs", () => {
    expect(parseAnsi(`a ${E}[1;31mb${E}[22m c${E}[0m d`)).toEqual([
      { text: "a ", style: {} },
      { text: "b", style: { bold: true, fg: 1 } },
      { text: " c", style: { fg: 1 } },
      { text: " d", style: {} },
    ])
    expect(parseAnsi("plain")).toEqual([{ text: "plain", style: {} }])
  })

  it("reads bright, 256 and true colours", () => {
    expect(parseAnsi(`${E}[92;104mx`)[0]?.style).toEqual({ fg: 10, bg: 12 })
    expect(parseAnsi(`${E}[38;5;208;48;2;1;2;3mx`)[0]?.style).toEqual({
      fg: 208,
      bg: "#010203",
    })
    expect(parseAnsi(`${E}[38:5:33mx`)[0]?.style).toEqual({ fg: 33 })
    expect(parseAnsi(`${E}[31m${E}[39mx`)[0]?.style).toEqual({})
  })

  it("maps colours to CSS for the dark log", () => {
    expect(cssColour(1)).toBe("#ff8389")
    expect(cssColour(16)).toBe("#000000")
    expect(cssColour(196)).toBe("#ff0000")
    expect(cssColour(232)).toBe("#080808")
    expect(cssOf({})).toBe("")
    expect(cssOf({ fg: 2, bold: true })).toBe("color:#42be65;font-weight:600")
    expect(cssOf({ inverse: true })).toBe(
      "color:#161616;background-color:#f4f4f4",
    )
  })
})
