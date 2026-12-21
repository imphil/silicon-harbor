<script lang="ts">
import type {
  ArtifactoryCredential,
  ClaudeCodeCredential,
  GitHubCredential,
  IbmCloudCredential,
  RequirementStatus,
} from "$shared/api"
import {
  Button,
  CopyButton,
  InlineLoading,
  InlineNotification,
  Link,
  ListItem,
  OrderedList,
  PasswordInput,
  TextInput,
} from "carbon-components-svelte"
import { untrack } from "svelte"
import { credentials } from "../stores"
import { checkedAgo } from "../stores/clock.svelte"
import { expiresIn, relativeTime } from "../view"
import RequirementIcon from "./RequirementIcon.svelte"

/** Settings › Credentials: what environments can sign in with, and its state. */

// Each time the pane opens: the main process checks again when the last
// check is over 10 minutes old (and asks docker-credential-icr, which may
// open the IBM Cloud sign-in).
$effect(() => {
  untrack(() => void credentials.init())
})

const github = $derived(credentials.status?.github)
const artifactory = $derived(credentials.status?.artifactory)
const ibmCloud = $derived(credentials.status?.ibmCloud)
const claudeCode = $derived(credentials.status?.claudeCode)
const signIn = $derived(github?.signIn)

function githubIcon(g: GitHubCredential): RequirementStatus["state"] {
  if (g.signIn) return "working"
  if (g.state === "ok") return "ok"
  return g.state === "unknown" || g.state === "invalid" ? "warn" : "missing"
}

function ibmCloudIcon(c: IbmCloudCredential): RequirementStatus["state"] {
  if (c.signingIn || c.state === "waiting") return "working"
  if (c.state === "ok") return "ok"
  return c.state === "unknown" || c.state === "outdated" ? "warn" : "missing"
}

function artifactoryIcon(a: ArtifactoryCredential): RequirementStatus["state"] {
  if (a.state === "ok") return "ok"
  return a.state === "missing" ? "missing" : "warn"
}

function claudeCodeIcon(c: ClaudeCodeCredential): RequirementStatus["state"] {
  if (c.state === "ok") return "ok"
  return c.state === "missing" ? "missing" : "warn"
}

// Artifactory form ------------------------------------------------------

let editing = $state(false)
let user = $state("")
let token = $state("")
let userTouched = $state(false)

const stored = $derived(
  artifactory !== undefined && artifactory.state !== "missing",
)
const showForm = $derived(
  artifactory !== undefined &&
    (artifactory.state === "missing" ||
      artifactory.state === "invalid" ||
      editing),
)
const canSave = $derived(
  !credentials.saving && user.trim() !== "" && (token.trim() !== "" || stored),
)

// Prefill the w3id: the stored one, else the github.ibm.com account's email address.
$effect(() => {
  if (userTouched) return
  user = artifactory?.user ?? github?.account?.email ?? ""
})

async function save(): Promise<void> {
  const saved = await credentials.saveArtifactory({ user, token })
  if (saved) {
    token = ""
    editing = false
  }
}

function cancelEdit(): void {
  editing = false
  token = ""
  userTouched = false
}

// Claude Code form ------------------------------------------------------

let editingKey = $state(false)
let key = $state("")

const showKeyForm = $derived(
  claudeCode !== undefined &&
    (claudeCode.state === "missing" ||
      claudeCode.state === "invalid" ||
      editingKey),
)
const keyStored = $derived(
  claudeCode !== undefined && claudeCode.state !== "missing",
)

async function saveKey(): Promise<void> {
  if (await credentials.saveClaudeCode({ key })) {
    key = ""
    editingKey = false
  }
}

function cancelKey(): void {
  editingKey = false
  key = ""
}
</script>

<div class="sh-creds">
  {#if credentials.loadError}
    <InlineNotification
      kind="error"
      lowContrast
      hideCloseButton
      title="Could not check your sign-ins."
      subtitle={credentials.loadError}
    />
  {/if}

  {#if !credentials.status}
    <InlineLoading description="Checking your sign-ins…" />
  {:else}
    {#if github}
      <section class="sh-cred" aria-labelledby="sh-cred-github" data-testid="cred-github">
        <header class="sh-cred-head">
          <RequirementIcon state={githubIcon(github)} />
          <h3 id="sh-cred-github">{github.host}</h3>
        </header>

        <p>{github.detail}</p>
        <p class="sh-muted sh-small">
          Your environments use this sign-in for Git, the GitHub CLI and other tools.
        </p>

        {#if signIn}
          <div class="sh-signin" data-testid="github-sign-in">
            {#if signIn.code}
              <p>
                Enter this code on the {github.host} page that opened in your browser, then
                confirm. It is already on your clipboard.
              </p>
              <div class="sh-code">
                <span class="sh-mono">{signIn.code}</span>
                <CopyButton text={signIn.code} feedback="Copied" iconDescription="Copy the code" />
              </div>
              <div class="sh-buttons">
                {#if signIn.url}
                  <Button kind="tertiary" size="small" href={signIn.url} target="_blank" rel="noreferrer">
                    Open {github.host}
                  </Button>
                {/if}
                <Button kind="ghost" size="small" on:click={() => credentials.cancelGitHubSignIn()}>
                  Cancel
                </Button>
              </div>
              <InlineLoading description="Waiting for you to confirm in the browser…" />
            {:else}
              <InlineLoading description="Starting the sign-in…" />
            {/if}
          </div>
        {:else}
          <div class="sh-buttons">
            {#if github.state === "no-cli"}
              <Button kind="tertiary" size="small" href="#/settings/computer">
                Install on This computer
              </Button>
            {:else if github.state === "ok"}
              <Button kind="ghost" size="small" on:click={() => credentials.signInGitHub()}>
                Sign in again
              </Button>
            {:else}
              <Button kind="primary" size="small" on:click={() => credentials.signInGitHub()}>
                Sign in
              </Button>
            {/if}
          </div>
        {/if}
        <p class="sh-muted sh-small" data-testid="github-checked">
          {checkedAgo(github.checkedAt, relativeTime)}
        </p>
      </section>
    {/if}

    {#if artifactory}
      <section class="sh-cred" aria-labelledby="sh-cred-artifactory" data-testid="cred-artifactory">
        <header class="sh-cred-head">
          <RequirementIcon state={artifactoryIcon(artifactory)} />
          <h3 id="sh-cred-artifactory">Artifactory</h3>
        </header>

        <p>{artifactory.detail}</p>
        {#if artifactory.renewalError}
          <InlineNotification
            kind="warning"
            lowContrast
            hideCloseButton
            title="Artifactory may stop working in your environments:"
            subtitle={`${artifactory.renewalError} Silicon Harbor keeps trying.`}
          />
        {/if}

        {#if showForm}
          <div class="sh-form">
            <p>Sign in once with an identity token from Artifactory:</p>
            <OrderedList>
              <ListItem>
                Open <Link href={artifactory.url} target="_blank" rel="noreferrer">{new URL(artifactory.url).host}</Link>
                and sign in with your w3id.
              </ListItem>
              <ListItem>
                Click the icon with your initial at the top right, then choose <strong>Edit Profile</strong>.
              </ListItem>
              <ListItem>Click <strong>Generate an Identity Token</strong>.</ListItem>
              <ListItem>Enter <strong>Silicon Harbor</strong> as the description and click <strong>Next</strong>.</ListItem>
              <ListItem>Copy the token that is shown and paste it below.</ListItem>
            </OrderedList>
            <TextInput
              labelText="w3id (your IBM email address)"
              placeholder="name@ibm.com"
              bind:value={user}
              on:input={() => (userTouched = true)}
            />
            <PasswordInput
              labelText="Identity token"
              placeholder={stored ? "Leave empty to keep your sign-in" : "Paste the token"}
              bind:value={token}
              hidePasswordLabel="Hide token"
              showPasswordLabel="Show token"
            />
            <div class="sh-buttons">
              <Button kind="primary" size="small" disabled={!canSave} on:click={save}>
                {credentials.saving ? "Signing in…" : "Sign in"}
              </Button>
              {#if editing}
                <Button kind="ghost" size="small" on:click={cancelEdit}>Cancel</Button>
              {/if}
              {#if stored && !editing}
                <Button kind="danger-ghost" size="small" on:click={() => credentials.removeArtifactory()}>
                  Sign out
                </Button>
              {/if}
            </div>
          </div>
        {:else}
          <div class="sh-buttons">
            <Button kind="ghost" size="small" on:click={() => (editing = true)}>
              Sign in again
            </Button>
            <Button kind="danger-ghost" size="small" on:click={() => credentials.removeArtifactory()}>
              Sign out
            </Button>
          </div>
        {/if}
        <p class="sh-muted sh-small">{checkedAgo(artifactory.checkedAt, relativeTime)}</p>
      </section>
    {/if}

    {#if ibmCloud}
      <section class="sh-cred" aria-labelledby="sh-cred-ibmcloud" data-testid="cred-ibmcloud">
        <header class="sh-cred-head">
          <RequirementIcon state={ibmCloudIcon(ibmCloud)} />
          <h3 id="sh-cred-ibmcloud">IBM Cloud</h3>
        </header>

        <p>{ibmCloud.detail}</p>
        <p class="sh-muted sh-small">
          Your environments use this sign-in to download their container images.
        </p>

        {#if ibmCloud.signingIn}
          <div class="sh-signin" data-testid="ibmcloud-sign-in">
            <p>Sign in to IBM Cloud in the browser window that opened.</p>
            <InlineLoading description="Waiting for the IBM Cloud sign-in…" />
            <div class="sh-buttons">
              <Button kind="ghost" size="small" on:click={() => credentials.cancelIbmCloudSignIn()}>
                Cancel
              </Button>
            </div>
          </div>
        {:else if ibmCloud.state === "no-helper" || ibmCloud.state === "outdated"}
          <div class="sh-buttons">
            <Button kind="tertiary" size="small" href="#/settings/computer">
              {ibmCloud.state === "outdated" ? "Update" : "Install"} on This computer
            </Button>
          </div>
        {:else if ibmCloud.state !== "ok"}
          <div class="sh-buttons">
            <Button kind="primary" size="small" on:click={() => credentials.signInIbmCloud()}>
              {ibmCloud.state === "waiting" ? "Show sign-in page" : "Sign in"}
            </Button>
          </div>
        {/if}
        <p class="sh-muted sh-small">{checkedAgo(ibmCloud.checkedAt, relativeTime)}</p>
      </section>
    {/if}

    {#if claudeCode}
      <section class="sh-cred" aria-labelledby="sh-cred-claude" data-testid="cred-claude-code">
        <header class="sh-cred-head">
          <RequirementIcon state={claudeCodeIcon(claudeCode)} />
          <h3 id="sh-cred-claude">Claude Code</h3>
        </header>

        <p>
          {claudeCode.detail}
          {#if claudeCode.state === "ok" && claudeCode.expiresAt}
            It {expiresIn(claudeCode.expiresAt)}.
          {/if}
        </p>
        <p class="sh-muted sh-small">
          Claude Code in your environments uses IBM's LiteLLM gateway with this key.
        </p>

        {#if showKeyForm}
          <div class="sh-form">
            <p>Create a key on LiteLLM, which works only in the IBM network:</p>
            <OrderedList>
              <ListItem>
                Open <Link href={claudeCode.url} target="_blank" rel="noreferrer">LiteLLM</Link>
                and sign in with your w3id.
              </ListItem>
              <ListItem>Create a key named <strong>Silicon Harbor</strong>.</ListItem>
              <ListItem>Copy the key that is shown and paste it below.</ListItem>
            </OrderedList>
            <PasswordInput
              labelText="Key"
              placeholder="Paste the key"
              bind:value={key}
              hidePasswordLabel="Hide key"
              showPasswordLabel="Show key"
            />
            <div class="sh-buttons">
              <Button
                kind="primary"
                size="small"
                disabled={credentials.saving || key.trim() === ""}
                on:click={saveKey}
              >
                {credentials.saving ? "Checking…" : "Save"}
              </Button>
              {#if editingKey}
                <Button kind="ghost" size="small" on:click={cancelKey}>Cancel</Button>
              {/if}
              {#if keyStored && !editingKey}
                <Button kind="danger-ghost" size="small" on:click={() => credentials.removeClaudeCode()}>
                  Remove key
                </Button>
              {/if}
            </div>
          </div>
        {:else}
          <div class="sh-buttons">
            <Button kind="ghost" size="small" on:click={() => (editingKey = true)}>
              Use another key
            </Button>
            <Button kind="danger-ghost" size="small" on:click={() => credentials.removeClaudeCode()}>
              Remove key
            </Button>
          </div>
        {/if}
        <p class="sh-muted sh-small">{checkedAgo(claudeCode.checkedAt, relativeTime)}</p>
      </section>
    {/if}
  {/if}

  <div class="sh-buttons sh-end">
    <Button
      kind="secondary"
      disabled={credentials.checking ||
        credentials.signingIn ||
        ibmCloud?.signingIn === true}
      on:click={() => credentials.check()}
    >
      {credentials.checking ? "Checking…" : "Check again"}
    </Button>
  </div>
</div>

<style>
  .sh-creds {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  .sh-cred {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
    background: var(--cds-layer-01, #f4f4f4);
    border-bottom: 1px solid var(--cds-border-subtle-01, #e0e0e0);
  }
  .sh-cred p {
    margin: 0;
    font-size: 0.875rem;
    line-height: 1.25rem;
  }
  .sh-cred-head {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .sh-cred-head h3 {
    margin: 0;
    font-size: 1rem;
    font-weight: 600;
    flex: 1;
    min-width: 0;
  }
  .sh-signin,
  .sh-form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
    background: var(--cds-layer-02, #ffffff);
  }
  .sh-code {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .sh-code .sh-mono {
    font-size: 1.75rem;
    letter-spacing: 0.1em;
  }
  .sh-buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .sh-end {
    justify-content: flex-end;
  }
  .sh-small {
    font-size: 0.75rem;
  }
</style>
