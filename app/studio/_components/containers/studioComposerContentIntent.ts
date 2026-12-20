/** Optional local draft metadata, sharing the exact atomic body/clear write.
 * It is a correlation fence for recovery, never native delivery authority. */
export function readStudioComposerContentIntent(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value) ? value : null
}

// A failed cache write cannot leave its older durable epoch trusted after a
// component remount in this renderer. This denies recovery; it stores no text
// or delivery record and is never an IndexedDB persistence fallback.
const failedScopes = new Set<string>()
export const isStudioComposerContentIntentCacheTrusted = (scopeKey: string) => !failedScopes.has(scopeKey)
export function noteStudioComposerContentIntentWrite(scopeKey: string, committed: boolean) {
  if (committed) failedScopes.delete(scopeKey)
  else failedScopes.add(scopeKey)
}
