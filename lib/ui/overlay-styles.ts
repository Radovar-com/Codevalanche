/**
 * Canonical overlay/menu surface classes for active platform UI.
 *
 * The Codevalanche Studio AI Model Selector remains the protected interaction
 * anchor for compact hierarchical menus. These classes align the shared
 * Radix primitives and shell popovers to the same token vocabulary without
 * mechanically rewriting that protected picker.
 */
export const PLATFORM_OVERLAY_MOTION_CLASS =
  "cv-surface"

const OVERLAY_SURFACE_CLASS = "cv-menu-surface z-50 rounded-cv-panel border border-[var(--cv-border-subtle)] text-[var(--cv-fg)] outline-none"

export const PLATFORM_OVERLAY_CONTENT_CLASS = `${OVERLAY_SURFACE_CLASS} overflow-hidden`

export const PLATFORM_OVERLAY_SCROLL_CONTENT_CLASS =
  `${OVERLAY_SURFACE_CLASS} max-h-(--radix-dropdown-menu-content-available-height) overflow-x-hidden overflow-y-auto`

export const PLATFORM_OVERLAY_ITEM_CLASS =
  "cv-menu-row cv-menu-item ui-hover-surface relative flex select-none items-center gap-2 rounded-cv-control min-h-[var(--cv-control-md)] px-3 py-1 text-platform-body text-[var(--cv-fg-secondary)] outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-[var(--cv-icon)] [&_svg:not([class*='text-'])]:text-[var(--ui-text-muted)]"

export const PLATFORM_OVERLAY_CHECK_ITEM_CLASS =
  "cv-menu-row cv-menu-item ui-hover-surface relative flex select-none items-center gap-2 rounded-cv-control min-h-[var(--cv-control-md)] py-1 ps-3 pe-8 text-platform-body text-[var(--cv-fg-secondary)] outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-[var(--cv-icon)]"

export const PLATFORM_OVERLAY_SELECTION_INDICATOR_CLASS =
  "pointer-events-none absolute end-3 flex size-[var(--cv-icon)] items-center justify-center"

export type PlatformOverlayPresentation = 'default' | 'compact'

// 16 Nov 2026 (owner: one scale): a compact row is the 32 px control, a 12/18 caption with 4 px above and below
// held to the control height; it was 34 px while it kept the default row's py-2.
export const PLATFORM_OVERLAY_COMPACT_ITEM_CLASS =
  "flex min-h-[var(--cv-control-md)] items-center gap-2 rounded-[var(--cv-radius-control)] px-2 py-1 text-platform-caption leading-[1.5]"

export const PLATFORM_OVERLAY_COMPACT_CONTENT_CLASS = "p-1"

export const PLATFORM_OVERLAY_COMPACT_LABEL_CLASS =
  "px-2 pb-1 pt-2 text-platform-caption font-medium uppercase tracking-wide text-[var(--ui-text-muted)]"

export const PLATFORM_OVERLAY_DESTRUCTIVE_ITEM_CLASS =
  "cv-menu-item ui-hover-destructive text-[var(--cv-danger)] *:[svg]:!text-[var(--cv-danger)]"

export const PLATFORM_SELECT_CAPTION_TRIGGER_CLASS = "text-platform-caption"

export type PlatformSelectTriggerPresentation = 'default' | 'caption' | 'caption-natural' | 'small'

// One caption for every small Select label: 12/18 at the default text size,
// following the text size setting like every other menu and Select text
// (owner, 16 Nov 2026: one scale everywhere, model menu included). The three
// names stay because callers say what the label is for.
export const PLATFORM_SELECT_NATURAL_CAPTION_TRIGGER_CLASS = "text-platform-caption"
export const PLATFORM_SELECT_SMALL_TRIGGER_CLASS = "text-platform-caption"

export const PLATFORM_TOOLTIP_SURFACE_CLASS =
  "rounded-[var(--cv-chat-radius)] border border-[color-mix(in_srgb,var(--ui-text-muted)_35%,transparent)] bg-[var(--ui-bg-surface)] px-3 py-2 text-[var(--ui-text-primary)]"

export const PLATFORM_OVERLAY_LABEL_CLASS =
  "px-3 py-2 text-platform-caption font-semibold uppercase tracking-[0.08em] text-[var(--ui-text-placeholder)]"

export const PLATFORM_OVERLAY_SEPARATOR_CLASS =
  "my-1 h-px bg-[var(--ui-border-subtle)]"

export const PLATFORM_OVERLAY_SHORTCUT_CLASS =
  "ms-auto text-platform-caption tabular-nums tracking-normal text-[var(--ui-text-muted)]"

export const PLATFORM_SIDEBAR_PANEL_CLASS =
  "overflow-hidden rounded-[var(--cv-radius-surface)] border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] shadow-[var(--shadow-lg)]"
