/**
 * The one layout every Settings page follows (owner, 12 Oct 2026).
 *
 * A page is a title, then titled groups; a group is a title over a card of
 * rows. Titles carry no subtitle. A row keeps its label and at most one line,
 * and only when that line says something the label does not. A group whose
 * card holds a single control never restates its own title inside the card.
 *
 * A Settings card is the library Card surface (components/ui/card.tsx), same
 * corners, border and fill, so Settings looks like every other surface. The
 * string is written out (this file is loaded alone by many test harnesses);
 * tests/components/codevalanche-settings-card-surface.test.mts keeps it equal
 * to CARD_SURFACE_CLASS in lib/ui/surface-styles.ts.
 */
export const SETTINGS_PAGE_CLASS = "space-y-6"

export const SETTINGS_WINDOW_HEADER_CLASS =
  "col-span-full flex min-h-10 items-center justify-between gap-2 border-b border-[var(--ui-border-subtle)] px-4 sm:px-6"

export const SETTINGS_PAGE_TITLE_CLASS =
  "text-platform-h3 font-semibold tracking-normal text-[var(--codevalanche-neutral-900)]"

export const SETTINGS_GROUP_CLASS = "space-y-3"

export const SETTINGS_GROUP_TITLE_CLASS =
  "text-platform-body font-semibold text-[var(--codevalanche-neutral-900)]"

/** Muted text that sits on a group title's line, such as a count; never a sentence under it. */
export const SETTINGS_GROUP_TITLE_TRAILING_CLASS = "text-platform-caption text-[var(--ui-text-muted)]"

export const SETTINGS_CARD_CLASS =
  "cv-card overflow-hidden rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]"

export const SETTINGS_ROW_LABEL_CLASS =
  "text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]"

export const SETTINGS_ROW_DESCRIPTION_CLASS = "mt-1 max-w-xl text-pretty text-platform-caption text-[var(--ui-text-muted)]"
