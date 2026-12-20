/**
 * aiProviderKeyRecognition.ts
 *
 * "Paste any key" on the AI connections wizard's choose step (owner, 29 Oct 2026): the key's
 * own prefix says whose it is, so the person pastes once and never picks a
 * vendor from a list first. Only prefixes a vendor actually issues are read;
 * a key that starts with plain `sk-` is OpenAI's or DeepSeek's, and the person
 * is asked which instead of being guessed for. A key nothing recognizes is not
 * refused: the offers below it still take it.
 *
 * Pure on purpose: nothing here touches the key store. Saving goes through the
 * matching API key offer's own `connect`, exactly as typing the key there would.
 */

/** The credential provider ids a pasted key can be saved under (`CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS`). */
type CodevalancheRecognizedKeyProvider = "anthropic" | "openai" | "gemini" | "grok" | "deepseek"

export type CodevalancheKeyRecognition =
  | { readonly kind: "empty" }
  | { readonly kind: "recognized"; readonly secretProviderId: CodevalancheRecognizedKeyProvider }
  | { readonly kind: "ambiguous"; readonly secretProviderIds: readonly CodevalancheRecognizedKeyProvider[] }
  | { readonly kind: "unknown" }

/** Longest prefix first, so `sk-ant-` is never read as a plain `sk-`. */
const PREFIXES: readonly { readonly prefix: string; readonly secretProviderId: CodevalancheRecognizedKeyProvider }[] = [
  { prefix: "sk-ant-", secretProviderId: "anthropic" },
  { prefix: "sk-proj-", secretProviderId: "openai" },
  { prefix: "sk-svcacct-", secretProviderId: "openai" },
  { prefix: "AIza", secretProviderId: "gemini" },
  { prefix: "xai-", secretProviderId: "grok" },
]

/** Both vendors issue bare `sk-…` keys; the person says which. */
const PLAIN_SK: readonly CodevalancheRecognizedKeyProvider[] = ["openai", "deepseek"]

export function recognizeCodevalancheProviderKey(raw: string): CodevalancheKeyRecognition {
  const key = raw.trim()
  if (key.length === 0) return { kind: "empty" }
  // Never mistake administration credentials, another vendor or malformed input for a usable model key.
  // Z.ai's official authentication docs specify Bearer auth, but no distinctive key format:
  // https://docs.z.ai/api-reference/introduction — leave it to an explicit catalog selection.
  if (!/^[A-Za-z0-9_-]+$/.test(key) || key.startsWith("sk-or-") || key.startsWith("sk-admin-") || key.startsWith("sk-sp-")) return { kind: "unknown" }
  for (const entry of PREFIXES) {
    if (key.startsWith(entry.prefix)) return key.length > entry.prefix.length
      ? { kind: "recognized", secretProviderId: entry.secretProviderId } : { kind: "unknown" }
  }
  if (key.startsWith("sk-") && key.length > 3) return { kind: "ambiguous", secretProviderIds: PLAIN_SK }
  return { kind: "unknown" }
}

/**
 * The wizard's API key offer for `secretProviderId`, read from the offers
 * themselves so this module keeps no second vendor table.
 */
export function findCodevalanchePastedKeyOffer<
  Offer extends { readonly driverId: string; readonly method: string; readonly advancedOnly?: boolean },
>(offers: readonly Offer[], secretProviderId: string): Offer | null {
  const matches = offers.filter(offer => offer.method === "api_key" && !offer.advancedOnly && offer.driverId === secretProviderId)
  return matches.length === 1 ? matches[0]! : null
}
