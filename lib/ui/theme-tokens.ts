import { CodevalancheUiError } from "./uiDomainErrors.ts"

/**
 * The Codevalanche theme token layer.
 *
 * Before this module a "theme" was not a thing you could hold: it was two
 * hand-maintained blocks of CSS in app/globals.css. This module makes a theme
 * a DATA OBJECT -- a named
 * token set with a base (light) map and a dark override map -- so a theme can
 * be swapped, validated, and eventually supplied by a user (transplant item
 * F-UX-8 / V-256).
 *
 * This is the LAYER, not a theme picker. Nothing here changes what renders
 * today: the built-in set is transcribed verbatim from app/globals.css and a
 * conformance test re-parses that stylesheet and asserts the two agree.
 *
 * TOTALITY is the invariant this layer exists to protect. The defect class is a
 * token that exists under one theme and not the other, which renders as a
 * missing value rather than as a wrong colour and so survives review. Here
 * totality is structural: resolveThemeTokens() always returns a value for every
 * canonical token name, and assertThemeTokenSetTotal() rejects a set whose dark
 * overrides mention a token its base never defined.
 */

export type ThemeMode = "light" | "dark"

/**
 * A theme expressed as data.
 *
 * `base` carries the complete light-mode value for every canonical token.
 * `darkOverrides` carries only the tokens whose value differs in dark mode;
 * anything absent is inherited from `base`, which mirrors how the CSS cascade
 * already behaves and keeps a theme author from having to restate ~100
 * theme-invariant values (radii, spacing, z-index, motion).
 */
export interface ThemeTokenSet {
  readonly id: string
  readonly label: string
  readonly base: Readonly<Record<string, string>>
  readonly darkOverrides: Readonly<Record<string, string>>
}

/** A fully resolved theme: one concrete value per token, no cascade left. */
export type ResolvedThemeTokens = Readonly<Record<string, string>>

type ThemeTokenSetProblem =
  | { readonly kind: "missing-token"; readonly token: string }
  | { readonly kind: "dark-only-token"; readonly token: string }
  | { readonly kind: "empty-value"; readonly token: string; readonly mode: ThemeMode }

export type ThemeTokenSetValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly problems: readonly ThemeTokenSetProblem[] }

// ---------------------------------------------------------------------------
// STATIC TOKEN AUTHORITY: app/globals.css owns the base/dark declarations.
// These maps are a checked runtime transcription, not a second palette owner.
// Edit the scoped CSS declarations first, update this transcription, then run:
// node --experimental-strip-types --test tests/components/theme-token-layer.test.mts
// That independent conformance test reads the stylesheet and compares both
// directions, including dark-only/missing/empty tokens and Studio scope rules.
// Keep runtime typography/density and specialized selectors out of this map.
// We retain this bounded check instead of adding a CSS generator: a generator
// would need to reproduce selector/cascade scoping without changing first paint.
// ---------------------------------------------------------------------------

/** Light ("base") values of the built-in Codevalanche token set. */
export const CODEVALANCHE_BASE_TOKENS = {
  "--brand-primary-color": "#6C5CFF",
  "--brand-accent-color": "#66EFE6",
  "--brand-font-family": "var(--font-codevalanche, system-ui, -apple-system, \"Segoe UI\", Roboto, Arial, sans-serif)",
  "--font-sans": "var(--brand-font-family)",
  "--codevalanche-brand-primary": "#10373A",
  "--codevalanche-brand-primary-hover": "#0F3235",
  "--codevalanche-brand-primary-light": "#456365",
  // The secondary accent, now per mode. It was ONE value for both modes until
  // 2026-09-05, and when the palette moved to the site's mint that single value
  // became a SECOND light accent at 1.39:1 on white -- the goal card's active
  // label and the `premium` button's far gradient stop both resolve through it,
  // and section 3 allows one accent per surface. These are the values the
  // runtime derivation already projects after hydration, so the pre-hydration
  // paint now agrees with the post-hydration paint instead of flashing a mint
  // that the projection immediately replaces. Measured: #587375 is 5.09:1 on
  // #FFFFFF and 4.70:1 on --ui-bg-page; white on #587375 is 5.09:1.
  "--codevalanche-brand-accent-blue": "#587375",
  "--codevalanche-brand-accent-glow": "#7E9395",
  "--codevalanche-dark-background": "#07090B",
  "--codevalanche-dark-surface": "#0D1114",
  "--codevalanche-dark-card": "#12181C",
  "--codevalanche-dark-elevated": "#1A2226",
  "--codevalanche-dark-border": "#262E32",
  "--codevalanche-light-background": "#F7F9FA",
  "--codevalanche-light-surface": "#FFFFFF",
  "--codevalanche-light-elevated": "#F0F2F3",
  "--codevalanche-light-border": "#E0E2E3",
  "--ui-bg-page": "var(--codevalanche-light-background)",
  "--ui-bg-surface": "var(--codevalanche-light-surface)",
  "--ui-bg-surface-2": "var(--codevalanche-light-elevated)",
  "--ui-bg-surface-hover": "color-mix(in srgb, var(--codevalanche-brand-primary) 6%, var(--codevalanche-light-surface))",
  "--ui-bg-selected": "color-mix(in srgb, var(--codevalanche-neutral-950) 5%, transparent)",
  "--ui-text-primary": "#0C1518",
  "--ui-text-secondary": "#29363B",
  "--ui-text-muted": "#45565E",
  "--ui-text-placeholder": "#627076",
  "--ui-border-subtle": "var(--codevalanche-light-border)",
  "--ui-border-default": "#C8CBCD",
  "--ui-border-strong": "#7E878B",
  "--cv-skeleton-base": "color-mix(in srgb, var(--ui-border-default) 62%, var(--ui-bg-surface-2))",
  "--cv-skeleton-sheen": "color-mix(in srgb, var(--ui-bg-page) 72%, transparent)",
  "--ui-switch-track-off": "#7E878B",
  "--ui-switch-track-on": "#10373a",
  "--ui-switch-thumb": "#ffffff",
  "--ui-switch-thumb-shadow": "0 1px 2px rgba(0, 0, 0, 0.18)",
  "--ui-ring-focus": "var(--codevalanche-brand-primary)",
  "--ui-brand-accent": "var(--codevalanche-brand-primary)",
  "--codevalanche-primary": "var(--ui-brand-accent)",
  "--ui-brand-accent-hover": "var(--codevalanche-brand-primary-hover)",
  "--ui-brand-accent-contrast": "#ffffff",
  "--ui-strong-fg": "#ffffff",
  "--ui-floating-overlay-bg": "rgba(255, 255, 255, 0.80)",
  "--ui-code-bg": "#020617",
  "--ui-code-fg": "#f1f5f9",
  "--ui-code-muted": "#94a3b8",
  "--ui-code-border": "rgba(255, 255, 255, 0.10)",
  "--ui-code-surface": "rgba(255, 255, 255, 0.04)",
  "--ui-code-surface-2": "rgba(2, 6, 23, 0.60)",
  "--ui-code-accent": "#ACF6F2",
  "--ui-code-hover-bg": "rgba(255, 255, 255, 0.10)",
  "--ui-device-frame": "#020617",
  "--ui-device-frame-control": "#334155",
  "--ui-device-screen": "#ffffff",
  "--ui-device-foreground": "#000000",
  "--ui-device-indicator": "rgba(0, 0, 0, 0.20)",
  "--ui-device-shadow": "0 0 0 1px rgba(0, 0, 0, 0.10), 0 4px 6px -1px rgba(0, 0, 0, 0.10), 0 10px 20px -5px rgba(0, 0, 0, 0.15), inset 0 1px 1px rgba(255, 255, 255, 0.05)",
  "--ui-device-elevated-shadow": "0 0 0 1px rgba(0, 0, 0, 0.10), 0 4px 6px -1px rgba(0, 0, 0, 0.10), 0 10px 20px -5px rgba(0, 0, 0, 0.15), 0 25px 50px -12px rgba(0, 0, 0, 0.25), inset 0 1px 1px rgba(255, 255, 255, 0.10)",
  "--shadow-color": "rgba(16, 20, 36, 0.08)",
  "--shadow-sm": "0 1px 2px var(--shadow-color)",
  "--shadow-md": "0 4px 6px var(--shadow-color)",
  "--shadow-lg": "0 10px 15px var(--shadow-color)",
  "--ui-radius-xs": "var(--cv-radius-control)",
  "--ui-radius-sm": "var(--cv-radius-control)",
  "--ui-radius-md": "var(--cv-radius-panel)",
  "--ui-radius-lg": "var(--cv-radius-surface)",
  "--ui-radius-xl": "var(--cv-radius-surface)",
  "--ui-radius-2xl": "var(--cv-radius-surface)",
  "--ui-radius-3xl": "var(--cv-radius-surface)",
  "--ui-radius-4xl": "var(--cv-radius-surface)",
  "--ui-radius-pill": "var(--cv-radius-pill)",
  "--ui-space-xs": "4px",
  "--ui-space-sm": "8px",
  "--ui-space-md": "12px",
  "--ui-space-lg": "16px",
  "--ui-space-xl": "24px",
  "--ui-space-2xl": "32px",
  "--ui-space-3xl": "48px",
  "--workspace-panel-radius": "var(--ui-radius-3xl)",
  "--workspace-panel-shadow": "0 18px 60px rgba(15, 23, 42, 0.06)",
  "--codevalanche-studio-sidebar-bg": "#f6f6f5",
  "--codevalanche-composer-shelf-bg": "#ffffff",
  "--codevalanche-effort-knob-bg": "var(--ui-bg-surface)",
  "--codevalanche-studio-app-bg": "#eeeeed",
  "--codevalanche-studio-panel-bg": "#fafafa",
  "--codevalanche-studio-frame-chrome": "#eeeeed",
  "--codevalanche-studio-frame-side": "#f6f6f5",
  "--codevalanche-studio-frame-lead": "#fafafa",
  "--codevalanche-studio-frame-task": "#f8f8f7",
  "--codevalanche-studio-frame-hairline": "#dcdddd",
  "--codevalanche-studio-frame-accent": "#87501c",
  "--codevalanche-studio-frame-selected": "#f5eee7",
  "--codevalanche-studio-shell-columns": "264px minmax(0, 1fr)",
  "--codevalanche-studio-titlebar-bg": "#eeeeed",
  "--codevalanche-studio-titlebar-fg": "#17181a",
  "--codevalanche-studio-titlebar-muted": "#55585e",
  "--codevalanche-studio-titlebar-icon": "#555C5E",
  "--codevalanche-studio-titlebar-logo-bg": "#0C1518",
  "--codevalanche-studio-titlebar-logo-fg": "#FFFFFF",
  "--codevalanche-studio-titlebar-control-hover-bg": "#E9ECF5",
  "--codevalanche-studio-titlebar-control-active-bg": "#E0E2E3",
  "--codevalanche-studio-titlebar-control-active-fg": "#0C1518",
  "--codevalanche-studio-titlebar-update-bg": "#0C1518",
  "--codevalanche-studio-titlebar-update-fg": "#FFFFFF",
  "--codevalanche-studio-titlebar-update-hover-bg": "#283033",
  "--codevalanche-studio-titlebar-update-border": "transparent",
  "--codevalanche-accent": "var(--ui-brand-accent)",
  "--codevalanche-accent-strong": "var(--ui-brand-accent)",
  "--codevalanche-accent-hover": "var(--ui-brand-accent-hover)",
  "--codevalanche-accent-muted": "color-mix(in srgb, var(--ui-brand-accent) 76%, var(--ui-text-muted))",
  "--codevalanche-accent-soft": "color-mix(in srgb, var(--ui-brand-accent) 10%, var(--ui-bg-surface))",
  "--codevalanche-selection": "var(--codevalanche-brand-primary)",
  "--codevalanche-page-bg": "radial-gradient(circle at 18% 12%, color-mix(in srgb, var(--codevalanche-brand-primary) 10%, transparent), transparent 30%), radial-gradient(circle at 86% 78%, color-mix(in srgb, var(--codevalanche-brand-accent-blue) 7%, transparent), transparent 32%), linear-gradient(180deg, var(--ui-bg-page) 0%, color-mix(in srgb, var(--ui-bg-surface-2) 68%, var(--ui-bg-page)) 58%, var(--ui-bg-page) 100%)",
  "--codevalanche-preview-tone-1": "linear-gradient(135deg, #F3F1FF 0%, #FFFFFF 52%, #F1F3FA 100%)",
  "--codevalanche-preview-tone-2": "linear-gradient(135deg, #EAF8FF 0%, #FFFFFF 52%, #F1F3FA 100%)",
  "--codevalanche-preview-tone-3": "linear-gradient(135deg, #F7F9FA 0%, #FFFFFF 52%, #E9F7F6 100%)",
  "--codevalanche-preview-tone-4": "linear-gradient(135deg, #EAF8F7 0%, #FFFFFF 52%, #F0F2F3 100%)",
  "--codevalanche-preview-glow": "radial-gradient(circle at 24% 18%, rgba(255, 255, 255, 0.90), transparent 28%), radial-gradient(circle at 78% 72%, color-mix(in srgb, var(--codevalanche-brand-accent-glow) 18%, transparent), transparent 24%)",
  "--codevalanche-preview-glass-bg": "color-mix(in srgb, var(--ui-bg-surface) 86%, transparent)",
  "--codevalanche-preview-glass-border": "color-mix(in srgb, var(--ui-border-subtle) 76%, transparent)",
  "--codevalanche-preview-glass-shadow": "var(--workspace-panel-shadow)",
  "--codevalanche-selection-ring": "0 0 0 3px color-mix(in srgb, var(--codevalanche-selection) 14%, transparent)",
  "--codevalanche-start-card-radius": "var(--ui-radius-lg)",
  "--codevalanche-library-project-radius": "14px",
  "--codevalanche-library-card-radius": "14px",
  "--codevalanche-library-preview-radius": "14px",
  "--codevalanche-library-demo-radius": "14px",
  "--codevalanche-library-empty-radius": "14px",
  "--background": "var(--ui-bg-page)",
  "--foreground": "var(--ui-text-primary)",
  "--card": "var(--ui-bg-surface)",
  "--card-foreground": "var(--ui-text-primary)",
  "--popover": "var(--ui-bg-surface)",
  "--popover-foreground": "var(--ui-text-primary)",
  "--primary": "var(--ui-brand-accent)",
  "--primary-foreground": "var(--ui-brand-accent-contrast)",
  "--secondary": "var(--ui-bg-surface-2)",
  "--secondary-foreground": "var(--ui-text-primary)",
  "--muted": "var(--ui-bg-surface-2)",
  "--muted-foreground": "var(--ui-text-muted)",
  "--accent": "var(--ui-bg-surface-hover)",
  "--accent-foreground": "var(--ui-text-primary)",
  "--destructive": "var(--ui-danger)",
  "--destructive-foreground": "#ffffff",
  "--ui-success": "#047857",
  "--ui-warning": "#946018",
  "--ui-danger": "#B42318",
  "--ui-danger-border": "color-mix(in srgb, var(--ui-danger) 34%, var(--ui-border-subtle))",
  "--ui-danger-bg": "color-mix(in srgb, var(--ui-danger) 10%, var(--ui-bg-surface))",
  "--ui-danger-text": "var(--ui-danger)",
  "--ui-info": "#10373A",
  // A branch joined main (SPEC-SINCRONIZARE violet line), as app/globals.css declares it.
  "--ui-merge": "#6D28D9",
  "--ui-glow": "color-mix(in srgb, var(--codevalanche-brand-accent-glow) 34%, transparent)",
  "--border": "var(--ui-border-subtle)",
  "--input": "var(--ui-border-strong)",
  "--ring": "var(--ui-ring-focus)",
  "--chart-1": "oklch(0.646 0.222 41.116)",
  "--chart-2": "oklch(0.6 0.118 184.704)",
  "--chart-3": "oklch(0.398 0.07 227.392)",
  "--chart-4": "oklch(0.828 0.189 84.429)",
  "--chart-5": "oklch(0.769 0.188 70.08)",
  "--radius": "0.625rem",
  "--sidebar": "var(--ui-bg-surface)",
  "--sidebar-foreground": "var(--ui-text-primary)",
  "--sidebar-primary": "var(--ui-brand-accent)",
  "--sidebar-primary-foreground": "var(--ui-brand-accent-contrast)",
  "--sidebar-accent": "var(--ui-bg-surface-hover)",
  "--sidebar-accent-foreground": "var(--ui-text-primary)",
  "--sidebar-border": "var(--ui-border-subtle)",
  "--sidebar-ring": "var(--ui-ring-focus)",
  "--codevalanche-cyan": "var(--codevalanche-brand-accent-blue)",
  "--codevalanche-cyan-light": "var(--codevalanche-brand-accent-glow)",
  "--codevalanche-red": "var(--ui-danger)",
  "--codevalanche-red-alt": "#DC2626",
  "--codevalanche-purple": "var(--codevalanche-brand-primary-light)",
  "--codevalanche-magenta": "#B55CFF",
  "--codevalanche-blue": "var(--codevalanche-brand-accent-blue)",
  "--codevalanche-teal": "var(--codevalanche-brand-primary)",
  "--codevalanche-teal-dark": "#0D2D2F",
  "--codevalanche-teal-hover": "var(--codevalanche-brand-primary-hover)",
  "--codevalanche-group-gray": "#7E878B",
  "--codevalanche-group-red": "#C25B5B",
  "--codevalanche-group-orange": "#C98A4B",
  "--codevalanche-group-yellow": "#BFA64A",
  "--codevalanche-group-green": "#4E9B77",
  "--codevalanche-group-blue": "#4E7FC9",
  "--codevalanche-group-purple": "#8A6BC9",
  "--codevalanche-neutral-950": "#0C1518",
  "--codevalanche-neutral-900": "#0C1518",
  "--codevalanche-neutral-800": "#283033",
  "--codevalanche-neutral-700": "#495053",
  "--codevalanche-neutral-600": "#555C5E",
  "--codevalanche-neutral-500": "#616769",
  "--codevalanche-neutral-400": "#A5A9AB",
  "--codevalanche-neutral-300": "#C8CBCD",
  "--codevalanche-neutral-200": "#E0E2E3",
  "--codevalanche-neutral-100": "#F0F2F3",
  "--codevalanche-neutral-50": "#F7F9FA",
  "--codevalanche-white": "#ffffff",
  "--codevalanche-black": "#0C1518",
  "--codevalanche-green": "var(--ui-success)",
  "--codevalanche-amber": "var(--ui-warning)",
  "--codevalanche-danger": "var(--ui-danger)",
  "--codevalanche-primary-600": "var(--ui-brand-accent-hover)",
  "--ui-bg-muted": "var(--ui-bg-surface-2)",
  "--ui-bg-surface-muted": "var(--ui-bg-surface-2)",
  "--switch-off-bg": "#C8CBCD",
  "--switch-off-hover-bg": "#E0E2E3",
  "--switch-off-hover-border": "#7E878B",
  "--switch-off-hover-thumb": "#7E878B",
  "--switch-off-pressed-bg": "#ffffff",
  "--switch-off-pressed-border": "var(--codevalanche-brand-primary-hover)",
  "--switch-off-pressed-thumb": "var(--codevalanche-brand-primary-hover)",
  "--switch-on-bg": "var(--codevalanche-brand-primary)",
  "--switch-on-hover-bg": "var(--codevalanche-brand-primary-hover)",
  "--switch-on-pressed-bg": "#0D2D2F",
  "--switch-disabled-off-bg": "#E0E2E3",
  "--switch-disabled-off-thumb": "#A5A9AB",
  "--switch-disabled-on-bg": "#A4B3B4",
  "--switch-thumb": "#ffffff",
  "--switch-focus-ring": "var(--codevalanche-brand-primary)",
  "--switch-thumb-shadow": "0 2px 3.5px rgba(0, 0, 0, 0.07)",
  "--scrollbar-size": "8px",
  "--scrollbar-radius": "999px",
  "--scrollbar-track": "transparent",
  "--scrollbar-thumb": "color-mix(in srgb, var(--codevalanche-neutral-500) 24%, transparent)",
  "--scrollbar-thumb-hover": "color-mix(in srgb, var(--codevalanche-neutral-500) 44%, transparent)",
  "--motion-fast": "120ms",
  "--motion-base": "200ms",
  "--motion-slow": "320ms",
  "--motion-panel": "220ms",
  "--ease-out": "cubic-bezier(0.16, 1, 0.3, 1)",
  "--ease-panel": "cubic-bezier(0.22, 0.61, 0.36, 1)",
  "--ease-spring": "cubic-bezier(0.34, 1.56, 0.64, 1)",
  "--codevalanche-studio-sidebar-width": "17.5rem",
  "--codevalanche-studio-side-panel-width": "min(32rem, calc(100vw - 2rem))",
  "--z-base": "0",
  "--z-dropdown": "1000",
  "--z-sticky": "1100",
  "--z-overlay": "1200",
  "--z-modal": "1300",
  "--z-popover": "1400",
  "--z-toast": "1500",
  "--z-tooltip": "1600",
} as const

/** Tokens the built-in set overrides when dark mode is active. */
export const CODEVALANCHE_DARK_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  "--ui-bg-page": "var(--codevalanche-dark-background)",
  "--ui-bg-surface": "var(--codevalanche-dark-surface)",
  "--ui-bg-surface-2": "var(--codevalanche-dark-card)",
  "--ui-bg-surface-hover": "var(--codevalanche-dark-elevated)",
  "--ui-bg-selected": "color-mix(in srgb, var(--codevalanche-neutral-950) 10%, transparent)",
  "--ui-text-primary": "#EEF4F5",
  "--ui-text-secondary": "#C7D1D5",
  "--ui-text-muted": "#9FADB4",
  "--ui-text-placeholder": "#76838A",
  "--ui-border-subtle": "var(--codevalanche-dark-border)",
  "--ui-border-default": "#35383A",
  "--ui-border-strong": "#647074",
  "--cv-skeleton-base": "color-mix(in srgb, var(--ui-border-default) 78%, var(--ui-bg-surface-2))",
  "--cv-skeleton-sheen": "color-mix(in srgb, var(--ui-text-primary) 8%, transparent)",
  "--ui-switch-track-off": "#647074",
  "--ui-switch-track-on": "#45a29b",
  "--ui-switch-thumb": "#ffffff",
  "--ui-switch-thumb-shadow": "0 1px 2px rgba(0, 0, 0, 0.18)",
  "--ui-ring-focus": "var(--codevalanche-brand-primary-light)",
  "--ui-brand-accent": "var(--codevalanche-brand-primary)",
  "--codevalanche-primary": "var(--ui-brand-accent)",
  "--ui-brand-accent-hover": "var(--codevalanche-brand-primary-hover)",
  "--ui-brand-accent-contrast": "#05100F",
  "--ui-strong-fg": "#05100F",
  "--ui-floating-overlay-bg": "rgba(7, 9, 11, 0.72)",
  "--ui-code-bg": "#020617",
  "--ui-code-fg": "#f1f5f9",
  "--ui-code-muted": "#94a3b8",
  "--ui-code-border": "rgba(255, 255, 255, 0.10)",
  "--ui-code-surface": "rgba(255, 255, 255, 0.04)",
  "--ui-code-surface-2": "rgba(2, 6, 23, 0.60)",
  "--ui-code-accent": "var(--codevalanche-brand-accent-glow)",
  "--ui-code-hover-bg": "rgba(255, 255, 255, 0.10)",
  "--ui-device-frame": "#020617",
  "--ui-device-frame-control": "#334155",
  "--ui-device-screen": "#ffffff",
  "--ui-device-foreground": "#000000",
  "--ui-device-indicator": "rgba(0, 0, 0, 0.20)",
  "--ui-device-shadow": "0 0 0 1px rgba(0, 0, 0, 0.10), 0 4px 6px -1px rgba(0, 0, 0, 0.10), 0 10px 20px -5px rgba(0, 0, 0, 0.15), inset 0 1px 1px rgba(255, 255, 255, 0.05)",
  "--ui-device-elevated-shadow": "0 0 0 1px rgba(0, 0, 0, 0.10), 0 4px 6px -1px rgba(0, 0, 0, 0.10), 0 10px 20px -5px rgba(0, 0, 0, 0.15), 0 25px 50px -12px rgba(0, 0, 0, 0.25), inset 0 1px 1px rgba(255, 255, 255, 0.10)",
  "--shadow-color": "rgba(0, 0, 0, 0.5)",
  "--shadow-sm": "0 1px 2px var(--shadow-color)",
  "--shadow-md": "0 4px 6px var(--shadow-color)",
  "--shadow-lg": "0 10px 15px var(--shadow-color)",
  "--workspace-panel-shadow": "0 18px 60px rgba(0, 0, 0, 0.45)",
  "--codevalanche-studio-sidebar-bg": "#0c0c0c",
  "--codevalanche-composer-shelf-bg": "#1d1d1d",
  "--codevalanche-effort-knob-bg": "color-mix(in srgb, white 90%, var(--ui-brand-accent))",
  "--codevalanche-studio-app-bg": "#070707",
  "--codevalanche-studio-panel-bg": "#101010",
  "--codevalanche-studio-frame-chrome": "#070707",
  "--codevalanche-studio-frame-side": "#0c0c0c",
  "--codevalanche-studio-frame-lead": "#101010",
  "--codevalanche-studio-frame-task": "#0e0e0e",
  "--codevalanche-studio-frame-hairline": "#282828",
  "--codevalanche-studio-frame-accent": "#ffc894",
  "--codevalanche-studio-frame-selected": "#463e37",
  "--codevalanche-studio-titlebar-bg": "#070707",
  "--codevalanche-studio-titlebar-fg": "#f5f5f5",
  "--codevalanche-studio-titlebar-muted": "#ababae",
  "--codevalanche-studio-titlebar-icon": "#9FADB4",
  "--codevalanche-studio-titlebar-logo-bg": "#F7F8FC",
  "--codevalanche-studio-titlebar-logo-fg": "#07090B",
  "--codevalanche-studio-titlebar-control-hover-bg": "#12181C",
  "--codevalanche-studio-titlebar-control-active-bg": "#1E2528",
  "--codevalanche-studio-titlebar-control-active-fg": "#FFFFFF",
  "--codevalanche-studio-titlebar-update-bg": "#F7F8FC",
  "--codevalanche-studio-titlebar-update-fg": "#07090B",
  "--codevalanche-studio-titlebar-update-hover-bg": "#D3D9DA",
  "--codevalanche-studio-titlebar-update-border": "rgba(255, 255, 255, 0.14)",
  "--codevalanche-accent": "var(--ui-brand-accent)",
  "--codevalanche-accent-strong": "var(--codevalanche-brand-primary-light)",
  "--codevalanche-accent-hover": "var(--ui-brand-accent-hover)",
  "--codevalanche-accent-muted": "color-mix(in srgb, var(--ui-brand-accent) 78%, var(--ui-text-muted))",
  "--codevalanche-accent-soft": "color-mix(in srgb, var(--ui-brand-accent) 16%, var(--ui-bg-surface-2))",
  "--codevalanche-selection": "var(--codevalanche-brand-primary-light)",
  "--codevalanche-page-bg": "radial-gradient(circle at 18% 12%, color-mix(in srgb, var(--codevalanche-brand-primary) 12%, transparent), transparent 32%), radial-gradient(circle at 86% 78%, color-mix(in srgb, var(--codevalanche-brand-accent-blue) 9%, transparent), transparent 34%), linear-gradient(180deg, var(--ui-bg-page) 0%, color-mix(in srgb, var(--ui-bg-surface-2) 46%, var(--ui-bg-page)) 58%, var(--ui-bg-page) 100%)",
  "--codevalanche-preview-tone-1": "linear-gradient(135deg, #0F2E2C 0%, #0D1114 52%, #07090B 100%)",
  "--codevalanche-preview-tone-2": "linear-gradient(135deg, #123A38 0%, #0D1114 52%, #07090B 100%)",
  "--codevalanche-preview-tone-3": "linear-gradient(135deg, #0D1114 0%, #12181C 52%, #07090B 100%)",
  "--codevalanche-preview-tone-4": "linear-gradient(135deg, #14322F 0%, #0D1114 52%, #07090B 100%)",
  "--codevalanche-preview-glow": "radial-gradient(circle at 24% 18%, rgba(255, 255, 255, 0.10), transparent 28%), radial-gradient(circle at 78% 72%, color-mix(in srgb, var(--codevalanche-brand-accent-glow) 16%, transparent), transparent 24%)",
  "--codevalanche-preview-glass-bg": "color-mix(in srgb, var(--ui-bg-surface) 84%, transparent)",
  "--codevalanche-preview-glass-border": "color-mix(in srgb, var(--ui-border-subtle) 78%, transparent)",
  "--codevalanche-preview-glass-shadow": "var(--workspace-panel-shadow)",
  "--codevalanche-selection-ring": "0 0 0 3px color-mix(in srgb, var(--codevalanche-selection) 24%, transparent)",
  "--codevalanche-start-card-radius": "var(--ui-radius-lg)",
  "--codevalanche-library-project-radius": "14px",
  "--codevalanche-library-card-radius": "14px",
  "--codevalanche-library-preview-radius": "14px",
  "--codevalanche-library-demo-radius": "14px",
  "--codevalanche-library-empty-radius": "14px",
  "--destructive": "var(--ui-danger)",
  "--destructive-foreground": "#05100F",
  "--ui-success": "#6FE3A1",
  "--ui-warning": "#FFD36B",
  "--ui-danger": "#FF9D84",
  "--ui-danger-border": "color-mix(in srgb, var(--ui-danger) 34%, var(--ui-border-subtle))",
  "--ui-danger-bg": "color-mix(in srgb, var(--ui-danger) 10%, var(--ui-bg-surface))",
  "--ui-danger-text": "var(--ui-danger)",
  "--ui-info": "var(--codevalanche-brand-accent-blue)",
  "--ui-merge": "#C4B5FD",
  "--ui-glow": "color-mix(in srgb, var(--codevalanche-brand-accent-glow) 24%, transparent)",
  "--codevalanche-cyan": "var(--codevalanche-brand-accent-blue)",
  "--codevalanche-cyan-light": "var(--codevalanche-brand-accent-glow)",
  "--codevalanche-teal": "var(--codevalanche-brand-primary)",
  "--codevalanche-teal-hover": "var(--codevalanche-brand-primary-hover)",
  "--codevalanche-group-gray": "#7B868B",
  "--codevalanche-group-red": "#C96A6A",
  "--codevalanche-group-orange": "#D29A55",
  "--codevalanche-group-yellow": "#CBB35A",
  "--codevalanche-group-green": "#57A984",
  "--codevalanche-group-blue": "#5D8DD6",
  "--codevalanche-group-purple": "#9678D6",
  "--codevalanche-red": "var(--ui-danger)",
  "--codevalanche-red-alt": "#FF9D84",
  "--codevalanche-purple": "var(--codevalanche-brand-primary-light)",
  "--codevalanche-magenta": "#D67BFF",
  "--codevalanche-blue": "var(--codevalanche-brand-accent-blue)",
  "--codevalanche-neutral-950": "#EEF4F5",
  "--codevalanche-neutral-900": "#EEF4F5",
  "--codevalanche-neutral-800": "#D2D8D9",
  "--codevalanche-neutral-700": "#B2B7B8",
  "--codevalanche-neutral-600": "#A6ABAC",
  "--codevalanche-neutral-500": "#9B9FA1",
  "--codevalanche-neutral-400": "#585B5D",
  "--codevalanche-neutral-300": "#35383A",
  "--codevalanche-neutral-200": "#1E2122",
  "--codevalanche-neutral-100": "#0E1012",
  "--codevalanche-neutral-50": "#07090B",
  "--codevalanche-white": "#07090B",
  "--codevalanche-black": "#EEF4F5",
  "--scrollbar-track": "transparent",
  "--scrollbar-thumb": "color-mix(in srgb, var(--codevalanche-neutral-500) 32%, transparent)",
  "--scrollbar-thumb-hover": "color-mix(in srgb, var(--codevalanche-neutral-500) 56%, transparent)",
  "--codevalanche-brand-primary": "#66EFE6",
  "--codevalanche-brand-primary-hover": "#7BF1EA",
  "--codevalanche-brand-primary-light": "#88F3EC",
  // The dark counterparts of the secondary accent. Before 2026-09-05 the light
  // values leaked into dark through the missing override; these are what the
  // runtime projects, so the static stylesheet and the projection now agree.
  // Measured: #94F4EE is 14.84:1 on --ui-bg-surface (the leaked mint was
  // 13.59:1); the glow keeps the value dark was already getting.
  "--codevalanche-brand-accent-blue": "#94F4EE",
  "--codevalanche-brand-accent-glow": "#ACF6F2",
})

/**
 * Kept as exported compatibility values for callers that still name the
 * historical Studio theme. Studio now inherits the document token map, so a
 * second viewport palette cannot mask a live Appearance seed edit.
 */
export const CODEVALANCHE_STUDIO_LIGHT_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({})

/** No separate dark viewport palette; see CODEVALANCHE_STUDIO_LIGHT_OVERRIDES. */
export const CODEVALANCHE_STUDIO_DARK_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({})

/** The canonical token vocabulary. A theme must cover all of these. */
export const CANONICAL_THEME_TOKEN_NAMES: readonly string[] = Object.freeze(
  Object.keys(CODEVALANCHE_BASE_TOKENS),
)

/** The built-in theme, as a named, swappable token set. */
export const CODEVALANCHE_THEME: ThemeTokenSet = Object.freeze({
  id: "codevalanche",
  label: "Codevalanche",
  base: CODEVALANCHE_BASE_TOKENS,
  darkOverrides: CODEVALANCHE_DARK_OVERRIDES,
})

/**
 * Compatibility identity for callers that used to ask for a Studio token set.
 * It intentionally resolves to the same values as the document theme: a
 * viewport-specific palette would shadow live Appearance edits below <html>.
 */
export const CODEVALANCHE_STUDIO_THEME: ThemeTokenSet = Object.freeze({
  id: "codevalanche-studio",
  label: "Codevalanche Studio",
  base: Object.freeze({ ...CODEVALANCHE_BASE_TOKENS, ...CODEVALANCHE_STUDIO_LIGHT_OVERRIDES }),
  darkOverrides: Object.freeze({ ...CODEVALANCHE_DARK_OVERRIDES, ...CODEVALANCHE_STUDIO_DARK_OVERRIDES }),
})

/** Every theme that ships with the product, keyed by id. */
export const BUILT_IN_THEMES: readonly ThemeTokenSet[] = Object.freeze([
  CODEVALANCHE_THEME,
  CODEVALANCHE_STUDIO_THEME,
])

export function findThemeTokenSet(id: string): ThemeTokenSet | undefined {
  return BUILT_IN_THEMES.find((theme) => theme.id === id)
}

/**
 * Resolve a token set for one mode into a flat map with no cascade left in it.
 *
 * Totality is structural here: the result always has exactly the keys of
 * `base`, so a caller can never read a token that resolves to undefined in one
 * mode and to a value in the other.
 */
export function resolveThemeTokens(set: ThemeTokenSet, mode: ThemeMode): ResolvedThemeTokens {
  if (mode === "light") return Object.freeze({ ...set.base })
  const resolved: Record<string, string> = { ...set.base }
  for (const [token, value] of Object.entries(set.darkOverrides)) {
    // A dark override for a token the base never declared would be a hole in
    // the light theme. assertThemeTokenSetTotal() is the gate that rejects it;
    // resolving stays total regardless so a bad set cannot blank the UI.
    resolved[token] = value
  }
  return Object.freeze(resolved)
}

/**
 * Validate that a token set is total: it covers the canonical vocabulary and
 * introduces nothing in dark that light does not also define.
 *
 * This is the check a user-supplied theme has to pass. It is deliberately
 * fail-closed -- an incomplete theme is rejected rather than merged over the
 * built-in one, because a silent merge is exactly how a half-defined theme
 * ships looking fine in the mode its author happened to be using.
 */
export function validateThemeTokenSet(
  set: ThemeTokenSet,
  canonicalNames: readonly string[] = CANONICAL_THEME_TOKEN_NAMES,
): ThemeTokenSetValidation {
  const problems: ThemeTokenSetProblem[] = []
  for (const token of canonicalNames) {
    if (!Object.prototype.hasOwnProperty.call(set.base, token)) {
      problems.push({ kind: "missing-token", token })
      continue
    }
    if (set.base[token].trim() === "") {
      problems.push({ kind: "empty-value", token, mode: "light" })
    }
  }
  for (const token of Object.keys(set.darkOverrides)) {
    if (!Object.prototype.hasOwnProperty.call(set.base, token)) {
      problems.push({ kind: "dark-only-token", token })
      continue
    }
    if (set.darkOverrides[token].trim() === "") {
      problems.push({ kind: "empty-value", token, mode: "dark" })
    }
  }
  return problems.length === 0 ? { ok: true } : { ok: false, problems }
}

/** Throwing form of validateThemeTokenSet, for use at a trust boundary. */
export function assertThemeTokenSetTotal(
  set: ThemeTokenSet,
  canonicalNames: readonly string[] = CANONICAL_THEME_TOKEN_NAMES,
): void {
  const result = validateThemeTokenSet(set, canonicalNames)
  if (result.ok) return
  const detail = result.problems
    .map((problem) =>
      problem.kind === "empty-value"
        ? `${problem.token} (empty in ${problem.mode})`
        : `${problem.token} (${problem.kind})`,
    )
    .join(", ")
  throw new CodevalancheUiError("theme_token_set_incomplete", `Theme token set "${set.id}" is not total: ${detail}`)
}

/**
 * Render a resolved token set as CSS declarations, so a swapped-in theme can be
 * applied by writing one style element instead of by rebuilding the stylesheet.
 */
export function themeTokensToCssText(tokens: ResolvedThemeTokens, selector = ":root"): string {
  const body = Object.entries(tokens)
    .map(([token, value]) => `  ${token}: ${value};`)
    .join("\n")
  return `${selector} {\n${body}\n}`
}

/**
 * Apply a resolved token set to a DOM element (normally documentElement).
 * Inline custom properties outrank the stylesheet, so this is how a user theme
 * takes effect without touching app/globals.css.
 */
export function applyThemeTokens(target: { style: Pick<CSSStyleDeclaration, "setProperty"> }, tokens: ResolvedThemeTokens): void {
  for (const [token, value] of Object.entries(tokens)) {
    target.style.setProperty(token, value)
  }
}
