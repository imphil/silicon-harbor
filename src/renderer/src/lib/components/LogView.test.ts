import { render, waitFor } from "@testing-library/svelte"
import { flushSync } from "svelte"
import { describe, expect, it, vi } from "vitest"
import type { LogLine, SiliconHarborApi } from "$shared/api"
import Host from "./LogViewHost.fixture.svelte"

const line = (text: string): LogLine => ({
  ts: "2026-12-06T12:00:00Z",
  level: "info",
  text,
})

const listeners: ((l: LogLine) => void)[] = []
const getLog = vi.fn(async () => [line("first")])
window.siliconHarbor = {
  getLog,
  onLog: (_id: string, cb: (l: LogLine) => void) => {
    listeners.push(cb)
    return () => listeners.splice(listeners.indexOf(cb), 1)
  },
} as unknown as SiliconHarborApi

/** Gives the log a layout: 1000 px of content in a 100 px box. */
function layout(pre: HTMLElement): void {
  let top = 0
  Object.defineProperty(pre, "scrollHeight", { value: 1000 })
  Object.defineProperty(pre, "clientHeight", { value: 100 })
  Object.defineProperty(pre, "scrollTop", {
    get: () => top,
    set: (v: number) => {
      top = Math.min(v, 900)
    },
  })
}

describe("LogView", () => {
  it("loads once per environment, not on every refresh", async () => {
    getLog.mockClear()
    const { rerender, getByTestId } = render(Host, { env: { id: "a" } })
    await waitFor(() =>
      expect(getByTestId("log").textContent).toContain("first"),
    )
    await rerender({ env: { id: "a" } }) // a refresh: same id, new object
    await rerender({ env: { id: "a" } })
    expect(getLog).toHaveBeenCalledTimes(1)
    await rerender({ env: { id: "b" } })
    expect(getLog).toHaveBeenCalledTimes(2)
  })

  it("follows new lines only while at the end", async () => {
    const { getByTestId } = render(Host, { env: { id: "c" } })
    await waitFor(() => getByTestId("log"))
    const pre = getByTestId("log")
    layout(pre)
    const push = (text: string) => {
      for (const cb of listeners) cb(line(text))
      flushSync()
    }

    push("second")
    expect(pre.scrollTop).toBe(900)

    pre.scrollTop = 200 // the user scrolls up
    pre.dispatchEvent(new Event("scroll"))
    push("third")
    expect(pre.scrollTop).toBe(200)

    pre.scrollTop = 900 // and back to the end
    pre.dispatchEvent(new Event("scroll"))
    push("fourth")
    expect(pre.textContent).toContain("fourth")
    expect(pre.scrollTop).toBe(900)
  })
})
