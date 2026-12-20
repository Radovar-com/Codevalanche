/**
 * Audit UI-04 (26 Sep 2026): a writer of a durable renderer preference says so.
 *
 * Every boot has a new origin, so what a renderer keeps only in `localStorage`
 * is gone after a restart. A writer of one of the listed preferences
 * (`STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS`) announces the value it just
 * stored; the Studio's mirror (`CodevalancheDurableRendererPreferencesMirror`)
 * keeps it on the server, and the Studio layout puts it back at the next boot.
 *
 * An event rather than a call, so a writer depends on nothing but this module,
 * which imports nothing: outside the Studio, or with nobody listening, the
 * announcement is simply not heard.
 */

export const CODEVALANCHE_DURABLE_RENDERER_PREFERENCE_EVENT = "codevalanche:durable-renderer-preference"

export type CodevalancheDurableRendererPreferenceAnnouncement = {
  readonly key: string
  /** Null: the writer removed it. */
  readonly value: string | null
}

export function announceCodevalancheDurableRendererPreference(key: string, value: string | null): void {
  try {
    const target = globalThis as { dispatchEvent?: (event: Event) => boolean }
    if (typeof target.dispatchEvent !== "function" || typeof CustomEvent !== "function") return
    target.dispatchEvent(new CustomEvent<CodevalancheDurableRendererPreferenceAnnouncement>(
      CODEVALANCHE_DURABLE_RENDERER_PREFERENCE_EVENT,
      { detail: { key, value } },
    ))
  } catch {
    // Keeping a preference for the next boot never stops the write it follows.
  }
}
