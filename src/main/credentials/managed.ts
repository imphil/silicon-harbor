import { mountSpec, type ProviderStore, readSecret } from "./provider"

/**
 * /run/secrets/CREDENTIALS_MANAGED = `yes`: something outside the
 * environment provides and renews its credentials, so the repository's
 * scripts neither ask for logins nor renew tokens (docs/user/repositories.md).
 * It says nothing about the secrets-changed hook: that is Devsy's,
 * and a hook shows it works by running. Owned by the core, not by
 * a provider, and always mounted, after every provider's secrets.
 */
export const MANAGED_SECRET = {
  name: "SH_MANAGED",
  target: "CREDENTIALS_MANAGED",
  value: "yes",
} as const

export const MARKER_SPEC = mountSpec(MANAGED_SECRET.name, MANAGED_SECRET.target)

/** Stores the marker unless it is there already. */
export async function ensureMarker(store: ProviderStore): Promise<void> {
  if ((await readSecret(store, MANAGED_SECRET.name)) === MANAGED_SECRET.value)
    return
  await store.setSecret(MANAGED_SECRET.name, MANAGED_SECRET.value)
}
