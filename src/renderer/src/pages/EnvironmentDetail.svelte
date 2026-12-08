<script lang="ts">
import type { Environment, UserError } from "$shared/api"
import {
  Breadcrumb,
  BreadcrumbItem,
  Button,
  InlineNotification,
  NotificationActionButton,
  OverflowMenu,
  OverflowMenuItem,
  StructuredList,
  StructuredListBody,
  StructuredListCell,
  StructuredListRow,
  Tab,
  TabContent,
  Tabs,
} from "carbon-components-svelte"
import ChevronDown from "carbon-icons-svelte/lib/ChevronDown.svelte"
import DeleteEnvironmentModal from "../lib/components/DeleteEnvironmentModal.svelte"
import ResetEnvironmentModal from "../lib/components/ResetEnvironmentModal.svelte"
import LogView from "../lib/components/LogView.svelte"
import OperationSteps from "../lib/components/OperationSteps.svelte"
import StatusTag from "../lib/components/StatusTag.svelte"
import { api } from "../lib/api"
import { attempt, environments, requirements } from "../lib/stores"
import { currentError, ideLabel, relativeTime, signInNotice } from "../lib/view"

let { params = {} }: { params?: { id?: string } } = $props()

const id = $derived(decodeURIComponent(params.id ?? ""))
const env = $derived(environments.byId(id))
let selectedTab = $state(0)
let deleting = $state<Environment | null>(null)
let resetting = $state<Environment | null>(null)

const op = $derived(env?.operation)
const showSteps = $derived(
  !!op &&
    (env?.state === "busy" ||
      env?.state === "failed" ||
      op.state === "cancelled" ||
      (op.kind === "create" && op.state === "running")),
)
const error = $derived(env ? currentError(env) : undefined)
const signIns = $derived(
  env?.state === "running" ? signInNotice(env.sidecar) : undefined,
)
// The other installed IDEs: opening in one makes it the environment's IDE.
const otherIdes = $derived(
  requirements.installedIdes.filter((i) => i !== env?.ide),
)
const cancelled = $derived(op?.state === "cancelled" ? op.error : undefined)
const heading = $derived.by(() => {
  if (!env) return id
  if (env.state === "busy" && op?.kind === "create")
    return `Setting up ${env.name}`
  if (env.state === "busy" && op?.kind === "start")
    return `Starting ${env.name}`
  return env.name
})

// A failed or stopped environment always offers to start again in the
// header: for "sign-in-retry" too, starting triggers the sign-in
// (docker-credential-icr opens the browser) and repeats the operation.
const startLabel = $derived(
  error?.action === "sign-in-retry"
    ? "Sign in and retry"
    : error || env?.state === "failed"
      ? "Retry"
      : "Start and open",
)
// The notification only carries what the header does not.
const extraAction = $derived(
  error?.action === "open-settings"
    ? "Open settings"
    : error?.action === "copy-diagnostics"
      ? "Copy diagnostics"
      : undefined,
)

function act(e: UserError | undefined): void {
  if (!env || !e) return
  if (e.action === "open-settings") window.location.hash = "#/settings/computer"
  else if (e.action === "copy-diagnostics")
    void attempt("Could not copy diagnostics", () =>
      api().copyDiagnostics(env.id),
    )
}

function formatDate(iso: string | undefined): string {
  if (!iso) return "—"
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? "—"
    : d.toLocaleDateString(undefined, {
        day: "numeric",
        month: "long",
        year: "numeric",
      })
}
</script>

<div class="sh-page">
  <Breadcrumb noTrailingSlash>
    <BreadcrumbItem href="#/">Environments</BreadcrumbItem>
    <BreadcrumbItem isCurrentPage>{env?.name ?? id}</BreadcrumbItem>
  </Breadcrumb>

  {#if !environments.loaded}
    <p class="sh-muted">Loading…</p>
  {:else if !env}
    <div class="sh-stack sh-gone">
      <h1>{id}</h1>
      <p>This environment does not exist (anymore).</p>
      <p><a href="#/">Back to environments</a></p>
    </div>
  {:else}
    <div class="sh-page-header sh-detail-header">
      <div class="sh-stack-tight">
        <div class="sh-title-row">
          <h1>{heading}</h1>
          <StatusTag {env} />
        </div>
        <p class="sh-muted">
          {env.repoUrl.replace(/^https:\/\//, "")} · {env.branch ?? "Default branch"} ·
          {ideLabel(env.ide)} · This computer
        </p>
      </div>
      <div class="sh-buttons">
        {#if env.state === "running"}
          <Button kind="secondary" on:click={() => environments.stop(env.id)}>Stop</Button>
          <Button on:click={() => environments.openInIde(env.id)}>
            Open in {ideLabel(env.ide)}
          </Button>
          {@render ideMenu(env)}
        {:else if env.state === "busy"}
          {#if op && (op.kind !== "stop" && op.kind !== "delete")}
            <Button kind="secondary" on:click={() => environments.cancel(env.id)}>
              Cancel
            </Button>
          {/if}
        {:else}
          <Button kind="danger-ghost" on:click={() => (deleting = env)}>Delete…</Button>
          <Button on:click={() => environments.start(env.id)}>{startLabel}</Button>
          {#if !error && env.state !== "failed"}{@render ideMenu(env)}{/if}
        {/if}
      </div>
    </div>

    {#if error}
      <InlineNotification
        kind="error"
        lowContrast
        hideCloseButton
        fullWidth
        title={error.title}
        subtitle={error.message}
        role="alert"
      >
        <svelte:fragment slot="actions">
          {#if extraAction}
            <NotificationActionButton on:click={() => act(error)}>
              {extraAction}
            </NotificationActionButton>
          {/if}
        </svelte:fragment>
      </InlineNotification>
    {:else if cancelled && env.state !== "busy"}
      <InlineNotification
        kind="info"
        lowContrast
        hideCloseButton
        fullWidth
        title={cancelled.title}
        subtitle={cancelled.message}
      />
    {:else if env.state === "running" && op?.kind === "create" && op.state === "succeeded"}
      <InlineNotification
        kind="success"
        lowContrast
        hideCloseButton
        fullWidth
        title={`${ideLabel(env.ide)} is open.`}
        subtitle="You can close this window; the environment keeps running."
      />
    {/if}

    <Tabs bind:selected={selectedTab}>
      <Tab label="Overview" />
      <Tab label="Log" />
      <svelte:fragment slot="content">
        <TabContent>
          <div class="sh-tab">
            {#if showSteps && op}
              <OperationSteps operation={op} ide={env.ide} />
            {:else}
              {#if signIns}
                <InlineNotification
                  kind={signIns.kind}
                  lowContrast
                  hideCloseButton
                  title="Sign-ins"
                  subtitle={signIns.text}
                />
              {/if}
              <StructuredList condensed>
                <StructuredListBody>
                  <StructuredListRow>
                    <StructuredListCell noWrap>Repository</StructuredListCell>
                    <StructuredListCell>{env.repoUrl}</StructuredListCell>
                  </StructuredListRow>
                  <StructuredListRow>
                    <StructuredListCell noWrap>Branch</StructuredListCell>
                    <StructuredListCell>
                      <span class="sh-mono">{env.branch ?? "Default branch"}</span>
                    </StructuredListCell>
                  </StructuredListRow>
                  <StructuredListRow>
                    <StructuredListCell noWrap>IDE</StructuredListCell>
                    <StructuredListCell>{ideLabel(env.ide)}</StructuredListCell>
                  </StructuredListRow>
                  <StructuredListRow>
                    <StructuredListCell noWrap>Runs on</StructuredListCell>
                    <StructuredListCell>This computer</StructuredListCell>
                  </StructuredListRow>
                  <StructuredListRow>
                    <StructuredListCell noWrap>Created</StructuredListCell>
                    <StructuredListCell>{formatDate(env.createdAt)}</StructuredListCell>
                  </StructuredListRow>
                  <StructuredListRow>
                    <StructuredListCell noWrap>Last used</StructuredListCell>
                    <StructuredListCell>{relativeTime(env.lastUsedAt)}</StructuredListCell>
                  </StructuredListRow>
                </StructuredListBody>
              </StructuredList>
              <div class="sh-secondary-actions">
                <Button
                  kind="ghost"
                  disabled={env.state !== "running"}
                  on:click={() => environments.openTerminal(env.id)}
                >
                  Open terminal
                </Button>
                <Button kind="ghost" on:click={() => environments.rebuild(env.id)}>
                  Rebuild
                </Button>
                <Button kind="ghost" on:click={() => (resetting = env)}>Reset…</Button>
                <Button
                  kind="ghost"
                  on:click={() =>
                    attempt("Could not copy diagnostics", () =>
                      api().copyDiagnostics(env.id),
                    )}
                >
                  Copy diagnostics
                </Button>
                {#if env.state === "running"}
                  <Button kind="danger-ghost" on:click={() => (deleting = env)}>
                    Delete…
                  </Button>
                {/if}
              </div>
              <p class="sh-muted sh-small">
                Rebuild sets the environment up again from the definition in its
                files. Your files are kept; anything installed by hand inside the
                environment is lost. Reset also replaces the files with a fresh copy
                of the repository, for example to get fixes to the environment
                definition: changes you have not pushed are lost.
              </p>
            {/if}
          </div>
        </TabContent>
        <TabContent>
          <div class="sh-tab">
            <LogView id={env.id} />
          </div>
        </TabContent>
      </svelte:fragment>
    </Tabs>
  {/if}
</div>

{#snippet ideMenu(e: Environment)}
  {#if otherIdes.length > 0}
    <OverflowMenu
      flipped
      icon={ChevronDown}
      iconDescription="Open in another IDE"
      class="sh-ide-menu"
      data-testid="ide-menu"
    >
      {#each otherIdes as other (other)}
        <OverflowMenuItem
          text={`Open in ${ideLabel(other)}`}
          on:click={() => environments.openInIde(e.id, other)}
        />
      {/each}
    </OverflowMenu>
  {/if}
{/snippet}

<DeleteEnvironmentModal bind:env={deleting} returnTo="/" />
<ResetEnvironmentModal bind:env={resetting} />

<style>
  .sh-detail-header {
    margin-top: 1rem;
  }
  .sh-title-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
  .sh-stack-tight {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .sh-stack-tight p {
    margin: 0;
  }
  .sh-buttons {
    display: flex;
    gap: 1px;
    flex-wrap: wrap;
  }
  .sh-tab {
    padding: 1.5rem 0;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  .sh-secondary-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .sh-small {
    font-size: 0.75rem;
    max-width: 40rem;
  }
  /* The IDE menu sits right next to the primary button, like a split button. */
  :global(.sh-ide-menu.bx--overflow-menu) {
    width: 3rem;
    height: 3rem;
    background: var(--cds-interactive-01, #0f62fe);
  }
  :global(.sh-ide-menu.bx--overflow-menu:hover),
  :global(.sh-ide-menu.bx--overflow-menu--open) {
    background: var(--cds-hover-primary, #0353e9);
  }
  :global(.sh-ide-menu .bx--overflow-menu__icon) {
    fill: #ffffff;
  }
  .sh-gone {
    margin-top: 1rem;
  }
  :global(.sh-page .bx--inline-notification) {
    max-width: none;
  }
</style>
