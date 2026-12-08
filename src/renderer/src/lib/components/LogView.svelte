<script lang="ts">
import { cssOf, parseAnsi } from "$shared/ansi"
import type { LogLine } from "$shared/api"
import { api } from "../api"
import { groupRuns, type LogRun, OUTCOME_LABEL } from "../log-runs"

let { id }: { id: string } = $props()

let lines = $state<LogLine[]>([])
let error = $state("")
let box = $state<HTMLDivElement | undefined>()
// Whether new lines scroll into view: until the user scrolls away from the end.
let follow = true
// Runs the user opened or closed; the others show only when they are the latest.
let toggled = $state(new Map<number, boolean>())

const runs = $derived(groupRuns(lines))
// Headings only once there is a run: a log from before runs has none.
const headings = $derived(runs.some((r) => r.ts !== undefined))

// The parent passes `env.id`, which reads the whole environment: without
// $derived the log would load again (and jump to the end) on every refresh.
const envId = $derived(id)

$effect(() => {
  follow = true
  toggled = new Map()
  let cancelled = false
  const pending: LogLine[] = []
  let loaded = false
  const unsubscribe = api().onLog(envId, (line) => {
    if (loaded) lines = [...lines, line]
    else pending.push(line)
  })
  api()
    .getLog(envId)
    .then((initial) => {
      if (cancelled) return
      lines = [...initial, ...pending]
      loaded = true
    })
    .catch((e: unknown) => {
      error = e instanceof Error ? e.message : String(e)
      loaded = true
    })
  return () => {
    cancelled = true
    unsubscribe()
  }
})

// Keep the newest line visible while following.
$effect(() => {
  void lines.length
  if (box && follow) box.scrollTop = box.scrollHeight
})

function onscroll(): void {
  if (box) follow = box.scrollHeight - box.scrollTop - box.clientHeight < 16
}

function isOpen(run: LogRun, index: number): boolean {
  return !headings || (toggled.get(run.start) ?? index === runs.length - 1)
}

function toggle(run: LogRun, index: number): void {
  toggled = new Map(toggled).set(run.start, !isOpen(run, index))
}

function time(ts: string): string {
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString()
}

function when(ts: string | undefined): string {
  const d = new Date(ts ?? "")
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
}
</script>

{#if error}
  <p class="sh-muted">The log is not available: {error}</p>
{:else if lines.length === 0}
  <p class="sh-muted">Nothing logged yet.</p>
{:else}
  <!-- Scrollable regions must be keyboard-focusable (WCAG 2.1.1). -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={box}
    class="sh-log"
    role="region"
    aria-label="Log"
    tabindex="0"
    {onscroll}
    data-testid="log"
  >
    {#each runs as run, index (run.start)}
      {@const open = isOpen(run, index)}
      {#if headings}
        <button
          type="button"
          class="sh-run"
          aria-expanded={open}
          onclick={() => toggle(run, index)}
          data-testid="log-run"
        >
          <span class="sh-run-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
          <span>{run.title}</span>
          {#if run.ts}<span class="sh-run-meta">{when(run.ts)}</span>{/if}
          {#if run.outcome}
            <span
              class="sh-run-outcome"
              class:sh-run-succeeded={run.outcome === "succeeded"}
              class:sh-run-failed={run.outcome === "failed"}
              class:sh-run-cancelled={run.outcome === "cancelled"}
            >{OUTCOME_LABEL[run.outcome]}</span>
          {/if}
        </button>
      {/if}
      {#if open}
        <pre class="sh-log-lines">{#each run.lines as line, i (i)}<span class:sh-log-error={line.level === "error"} class:sh-log-warn={line.level === "warn"}>{time(line.ts)}  {#each parseAnsi(line.text) as seg}<span style={cssOf(seg.style) || undefined}>{seg.text}</span>{/each}
</span>{/each}</pre>
      {/if}
    {/each}
  </div>
{/if}

<style>
  .sh-log {
    max-height: 24rem;
    overflow: auto;
    padding: 1rem;
    background: #161616;
    color: #f4f4f4;
    font-family: "IBM Plex Mono", monospace;
    font-size: 0.75rem;
    line-height: 1.125rem;
  }
  .sh-log:focus {
    outline: 2px solid var(--cds-focus, #0f62fe);
    outline-offset: -2px;
  }
  .sh-log-lines {
    margin: 0 0 0.5rem;
    font: inherit;
    white-space: pre-wrap;
  }
  .sh-run {
    display: flex;
    gap: 0.75rem;
    align-items: baseline;
    width: 100%;
    margin: 0 0 0.25rem;
    padding: 0.25rem 0.5rem;
    border: none;
    background: #262626;
    color: #f4f4f4;
    font: inherit;
    font-weight: 600;
    text-align: left;
    cursor: pointer;
  }
  .sh-run:hover {
    background: #333333;
  }
  .sh-run:focus-visible {
    outline: 2px solid var(--cds-focus, #0f62fe);
    outline-offset: -2px;
  }
  .sh-run-chevron {
    width: 0.75rem;
  }
  .sh-run-meta {
    color: #c6c6c6;
    font-weight: 400;
  }
  .sh-run-outcome {
    margin-left: auto;
    font-weight: 400;
  }
  .sh-run-succeeded {
    color: #42be65;
  }
  .sh-run-failed {
    color: #ffb3b8;
  }
  .sh-run-cancelled {
    color: #f1c21b;
  }
  .sh-log-error {
    color: #ffb3b8;
  }
  .sh-log-warn {
    color: #f1c21b;
  }
</style>
