import { api } from "../api"
import { CredentialStore } from "./credentials.svelte"
import { EnvironmentStore } from "./environments.svelte"
import { RequirementStore } from "./requirements.svelte"
import { SettingsStore } from "./settings.svelte"

export { attempt, notifications } from "./notifications.svelte"

/** App-wide singletons. Initialised once from App.svelte. */
export const environments = new EnvironmentStore(api)
export const requirements = new RequirementStore(api)
export const settings = new SettingsStore(api)
/** Loaded at app start: the header's Ready status includes the sign-ins. */
export const credentials = new CredentialStore(api)
