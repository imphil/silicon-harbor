/**
 * Terminal escape sequences in program output. Programs colour their output
 * with SGR sequences (ESC [ … m); the environment log shows those as colours.
 * Every other sequence (cursor movement, erasing, window titles) means
 * nothing in a log and is dropped.
 */

const ESCAPES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences consist of control characters
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-~])?/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences consist of control characters
const SGR = /^\x1b\[([0-9;:]*)m$/

/** `text` without any escape sequence: for plain-text logs and messages. */
export function stripAnsi(text: string): string {
  return text.replace(ESCAPES, "")
}

/** `text` with its colours (SGR sequences) and nothing else that escapes. */
export function keepColours(text: string): string {
  return text.replace(ESCAPES, (seq) => (SGR.test(seq) ? seq : ""))
}

/** A colour: an index into the 256-colour palette, or "#rrggbb". */
export type AnsiColour = number | string

export interface AnsiStyle {
  fg?: AnsiColour
  bg?: AnsiColour
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
}

export interface AnsiSegment {
  text: string
  style: AnsiStyle
}

/** `text` split into runs of the same style. */
export function parseAnsi(text: string): AnsiSegment[] {
  const segments: AnsiSegment[] = []
  let style: AnsiStyle = {}
  let last = 0
  for (const m of text.matchAll(ESCAPES)) {
    const start = m.index ?? 0
    if (start > last)
      segments.push({ text: text.slice(last, start), style: { ...style } })
    last = start + m[0].length
    const sgr = SGR.exec(m[0])
    if (sgr) style = applySgr(style, sgr[1] ?? "")
  }
  if (last < text.length)
    segments.push({ text: text.slice(last), style: { ...style } })
  return segments
}

function applySgr(current: AnsiStyle, params: string): AnsiStyle {
  const codes = params.split(/[;:]/).map((p) => (p === "" ? 0 : Number(p)))
  let s = { ...current }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i] ?? 0
    if (c === 0) s = {}
    else if (c === 1) s.bold = true
    else if (c === 2) s.dim = true
    else if (c === 3) s.italic = true
    else if (c === 4) s.underline = true
    else if (c === 7) s.inverse = true
    else if (c === 22) {
      delete s.bold
      delete s.dim
    } else if (c === 23) delete s.italic
    else if (c === 24) delete s.underline
    else if (c === 27) delete s.inverse
    else if (c >= 30 && c <= 37) s.fg = c - 30
    else if (c >= 90 && c <= 97) s.fg = c - 90 + 8
    else if (c === 39) delete s.fg
    else if (c >= 40 && c <= 47) s.bg = c - 40
    else if (c >= 100 && c <= 107) s.bg = c - 100 + 8
    else if (c === 49) delete s.bg
    else if (c === 38 || c === 48) {
      const key = c === 38 ? "fg" : "bg"
      if (codes[i + 1] === 5) {
        const n = codes[i + 2]
        if (n !== undefined && n >= 0 && n <= 255) s[key] = n
        i += 2
      } else if (codes[i + 1] === 2) {
        const [r, g, b] = codes.slice(i + 2, i + 5)
        if (b !== undefined) s[key] = hex(r ?? 0, g ?? 0, b)
        i += 4
      }
    }
  }
  return s
}

// The 16 basic colours, readable on the log's dark background (#161616):
// "black" is a grey, the others are the light tints of the IBM palette.
const BASIC = [
  "#8d8d8d",
  "#ff8389",
  "#42be65",
  "#f1c21b",
  "#78a9ff",
  "#be95ff",
  "#3ddbd9",
  "#c6c6c6",
  "#a8a8a8",
  "#ffb3b8",
  "#6fdc8c",
  "#fddc69",
  "#a6c8ff",
  "#d4bbff",
  "#9ef0f0",
  "#ffffff",
]
const LOG_FG = "#f4f4f4"
const LOG_BG = "#161616"

function hex(r: number, g: number, b: number): string {
  const h = (v: number) =>
    Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0")
  return `#${h(r)}${h(g)}${h(b)}`
}

/** The CSS colour of a palette index or "#rrggbb". */
export function cssColour(c: AnsiColour): string {
  if (typeof c === "string") return c
  if (c < 16) return BASIC[c] ?? LOG_FG
  if (c < 232) {
    const level = (v: number) => (v === 0 ? 0 : 55 + v * 40)
    const i = c - 16
    return hex(
      level(Math.floor(i / 36)),
      level(Math.floor(i / 6) % 6),
      level(i % 6),
    )
  }
  const grey = 8 + (c - 232) * 10
  return hex(grey, grey, grey)
}

/** The inline CSS for a style; "" for the default style. */
export function cssOf(style: AnsiStyle): string {
  let fg = style.fg === undefined ? undefined : cssColour(style.fg)
  let bg = style.bg === undefined ? undefined : cssColour(style.bg)
  if (style.inverse) [fg, bg] = [bg ?? LOG_BG, fg ?? LOG_FG]
  const css: string[] = []
  if (fg) css.push(`color:${fg}`)
  if (bg) css.push(`background-color:${bg}`)
  if (style.bold) css.push("font-weight:600")
  if (style.dim) css.push("opacity:0.7")
  if (style.italic) css.push("font-style:italic")
  if (style.underline) css.push("text-decoration:underline")
  return css.join(";")
}
