import { stripAnsi } from "$shared/ansi"
import type { LogLine, OperationKind } from "$shared/api"

/** One operation's part of an environment's log. */
export interface LogRun {
  /** Index of the run's first line in the whole log: a stable key. */
  start: number
  /** Undefined for lines logged before the first run. */
  kind?: OperationKind
  title: string
  /** ISO 8601: when the run started. */
  ts?: string
  outcome?: LogLine["outcome"]
  lines: LogLine[]
}

const TITLE: Record<OperationKind, string> = {
  create: "Setup",
  start: "Start",
  stop: "Stop",
  rebuild: "Rebuild",
  reset: "Reset",
  delete: "Delete",
}

/** Run headings written before lines carried `run`: "── Rebuilding x ──". */
const OLD_HEADING = /^── (.+) ──$/

/** Splits a log into runs; heading lines become the runs' titles. */
export function groupRuns(lines: LogLine[]): LogRun[] {
  const runs: LogRun[] = []
  lines.forEach((line, index) => {
    const old = line.run ? null : OLD_HEADING.exec(stripAnsi(line.text))
    if (line.run || old) {
      runs.push({
        start: index,
        kind: line.run,
        title: line.run ? TITLE[line.run] : (old?.[1] ?? ""),
        ts: line.ts,
        lines: [],
      })
      return
    }
    let run = runs.at(-1)
    if (!run) {
      run = { start: index, title: "Earlier entries", lines: [] }
      runs.push(run)
    }
    run.lines.push(line)
    if (line.outcome) run.outcome = line.outcome
  })
  return runs
}

export const OUTCOME_LABEL: Record<NonNullable<LogLine["outcome"]>, string> = {
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
}
