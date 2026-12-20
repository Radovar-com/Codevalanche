/**
 * The one card surface (UI library, Nov 2026). `components/ui/card.tsx` draws
 * it, and plain class lists that cannot render a component (the Settings
 * layout constants) take the same string from here, so a Settings card and a
 * library Card can never drift apart.
 */
export const CARD_SURFACE_CLASS =
  "rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]"

/** The library Card's `inset` variant: a quieter panel inside a surface (a
 *  selection bar, a summary strip). Same string as `Card variant="inset"`. */
export const CARD_INSET_CLASS =
  "rounded-cv-control bg-[var(--cv-surface-raised)]"
