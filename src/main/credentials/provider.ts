/**
 * Helpers for the Devsy secrets Silicon Harbor keeps: environments get some
 * of them in /run/secrets (`--secret NAME,type=mount,target=FILE` on `up`),
 * the credential sidecars others (credentials/sidecar.ts).
 */

/** What a provider needs from Devsy's secret store (DevsyClient). */
export interface ProviderStore {
  listSecrets(): Promise<Array<{ name: string; availability: string }>>
  getSecret(name: string): Promise<string>
  setSecret(name: string, value: string): Promise<void>
  deleteSecret(name: string): Promise<void>
}

/** A secret's value, or undefined when it is missing or unreadable. */
export async function readSecret(
  store: ProviderStore,
  name: string,
): Promise<string | undefined> {
  const entry = (await store.listSecrets()).find((e) => e.name === name)
  if (entry?.availability !== "available") return undefined
  return (await store.getSecret(name)) || undefined
}

export function mountSpec(secret: string, target: string): string {
  return `${secret},type=mount,target=${target}`
}
