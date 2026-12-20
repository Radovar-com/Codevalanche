/**
 * Canonical email normalization for the Codevalanche account store: trim + lowercase.
 * Deliberately NO plus-stripping and NO dot-stripping — those are provider-specific
 * conventions; treating person+a@x and person@x as the same account would merge
 * identities the user considers distinct.
 */
export function normalizeCodevalancheAccountEmail(raw: string): string {
  return raw.trim().toLowerCase()
}
