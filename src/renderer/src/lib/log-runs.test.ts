import { describe, expect, it } from "vitest"
import type { LogLine } from "$shared/api"
import { groupRuns } from "./log-runs"

const at = (text: string, extra: Partial<LogLine> = {}): LogLine => ({
  ts: "2026-12-08T08:00:00Z",
  level: "info",
  text,
  ...extra,
})

describe("groupRuns", () => {
  it("splits the log at run headings and keeps each run's outcome", () => {
    const runs = groupRuns([
      at("left over"),
      at("── Creating vldChip ──", { run: "create" }),
      at("Cloning…"),
      at("The container image could not be built.", {
        level: "error",
        outcome: "failed",
      }),
      at("── Rebuilding vldChip ──", { run: "rebuild" }),
      at("Building…"),
    ])
    expect(
      runs.map((r) => [r.start, r.title, r.outcome, r.lines.length]),
    ).toEqual([
      [0, "Earlier entries", undefined, 1],
      [1, "Setup", "failed", 2],
      [4, "Rebuild", undefined, 1],
    ])
  })

  it("recognises headings logged before runs were marked", () => {
    const runs = groupRuns([at("── Rebuilding vldchip ──"), at("Building…")])
    expect(runs).toHaveLength(1)
    expect(runs[0].title).toBe("Rebuilding vldchip")
  })
})
