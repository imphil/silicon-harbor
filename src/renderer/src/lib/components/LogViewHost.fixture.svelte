<script lang="ts">
// Passes the id like EnvironmentDetail does: read through the environment.
import LogView from "./LogView.svelte"

let { env }: { env: { id: string } } = $props()
</script>

<LogView id={env.id} />
