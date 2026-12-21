<script lang="ts">
import {
  InlineNotification,
  NotificationActionButton,
} from "carbon-components-svelte"
import { push } from "svelte-spa-router"
import { extraCredentialIssues } from "../readiness"
import { credentials, requirements } from "../stores"

// This computer first; then the sign-ins it does not already show.
const signIns = $derived(
  extraCredentialIssues(
    credentials.status,
    requirements.issues.map((r) => r.id),
  ),
)
const count = $derived(requirements.issues.length + signIns.length)
const first = $derived(requirements.issues[0])
const firstSignIn = $derived(signIns[0])

const title = $derived.by(() => {
  if (count > 1) {
    if (signIns.length === 0)
      return `${count} things on this computer need attention.`
    if (!first) return `${count} sign-ins need attention.`
    return `${count} things need attention.`
  }
  if (first)
    return first.state === "missing"
      ? `${first.title} is not installed.`
      : `${first.title} needs a change.`
  if (firstSignIn)
    return firstSignIn.state === "missing"
      ? `You are not signed in to ${firstSignIn.title}.`
      : `Your ${firstSignIn.title} sign-in needs attention.`
  return ""
})
const subtitle = $derived.by(() => {
  if (count > 1) return ""
  if (first) return first.detail.replace(/^Not installed\.\s*/, "")
  return firstSignIn?.detail ?? ""
})
const target = $derived(first ? "/settings/computer" : "/settings/credentials")
</script>

{#if count > 0}
  <div class="sh-issue-bar" data-testid="issue-bar">
    <InlineNotification
      kind="warning"
      lowContrast
      hideCloseButton
      fullWidth
      {title}
      {subtitle}
    >
      <svelte:fragment slot="actions">
        <NotificationActionButton on:click={() => push(target)}>
          Fix in Settings
        </NotificationActionButton>
      </svelte:fragment>
    </InlineNotification>
  </div>
{/if}

<style>
  .sh-issue-bar :global(.bx--inline-notification) {
    margin: 0 0 1.5rem;
    max-width: none;
  }
</style>
