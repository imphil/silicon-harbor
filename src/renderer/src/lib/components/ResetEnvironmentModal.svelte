<script lang="ts">
import type { Environment } from "$shared/api"
import { Modal } from "carbon-components-svelte"
import { environments } from "../stores"

let { env = $bindable(null) }: { env?: Environment | null } = $props()

let open = $state(false)
let target = $state<Environment | null>(null)

$effect(() => {
  if (env) {
    target = env
    open = true
  }
})

function close(): void {
  open = false
  env = null
}

async function confirm(): Promise<void> {
  const current = target
  close()
  if (current) await environments.reset(current.id)
}
</script>

<Modal
  bind:open
  danger
  size="sm"
  modalLabel={target?.name ?? ""}
  modalHeading="Reset this environment?"
  aria-label={`Reset ${target?.name ?? "this environment"}?`}
  primaryButtonText="Reset"
  secondaryButtonText="Cancel"
  on:click:button--secondary={close}
  on:close={close}
  on:submit={confirm}
>
  <p>
    This deletes the files of <strong>{target?.name}</strong> and sets it up again
    from a fresh copy of the repository ({target?.branch ?? "default branch"}).
    Changes you have not pushed to github.ibm.com are lost.
  </p>
</Modal>
