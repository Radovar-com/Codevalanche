/**
 * The app-icon catalog: which tiles Codevalanche can wear in the dock or taskbar.
 *
 * WHAT DEFECT THIS PREVENTS. An icon picker has two halves that live in
 * different processes -- the preview the renderer paints, and the file the
 * native shell hands to the window. Kept apart they drift, and the user picks
 * a tile that is not the tile the dock shows. This module is the one list;
 * `desktop/src-tauri/src/window/app_icon.rs` mirrors only the id-to-file
 * mapping it needs, and the last test in
 * `tests/codevalanche-brand-assets.test.mts` ("the Tauri shell, the installer
 * and the icon gallery resolve to the same three sets") fails the moment the
 * two lists stop naming the same icons. (Until 2026-09-05 this paragraph named
 * `desktop/electron/app-icon.cjs` and a `tests/components/` file, neither of
 * which has existed since the Tauri cutover.)
 *
 * NO COLOUR IS AUTHORED HERE. All three tiles are drawn by
 * `scripts/generate-codevalanche-brand-assets.mjs` from `public/codevalanche-mark.svg`
 * into `public/app-icons/` (previews) and `desktop/src-tauri/app-icons/` (the
 * native ICOs); this module only names them. Until 2026-09-05 the `default`
 * preview pointed at `codevalanche-studio-icon-512.png`, a glass-slab-and-brain
 * render that was not a Codevalanche mark at all and matched neither the window
 * icon nor the other two tiles.
 *
 * Pure and dependency-free: the settings panel, the desktop bridge and the test
 * suite all read the same rows without pulling in React or Electron.
 */

export type CodevalancheAppIconId = "default" | "light" | "blue" | "midnight"

export type CodevalancheAppIconOption = {
  readonly id: CodevalancheAppIconId
  /** Shown under the tile and read out to assistive technology. */
  readonly label: string
  /** One line of why a user would pick this one. */
  readonly description: string
  /** Public URL the settings panel previews. Served by Next from `public/`. */
  readonly previewSrc: string
}

export const DEFAULT_CODEVALANCHE_APP_ICON_ID: CodevalancheAppIconId = "default"

/**
 * Display order, which is also the tab order in the picker. `default` is first
 * because it is what an untouched install wears.
 */
const CODEVALANCHE_APP_ICON_OPTIONS: readonly CodevalancheAppIconOption[] = Object.freeze([
  Object.freeze({
    id: "default" as const,
    label: "Dark",
    description: "The icon Codevalanche ships with: the mark in white on the dark tile.",
    previewSrc: "/app-icons/codevalanche-app-icon-default.svg",
  }),
  Object.freeze({
    id: "light" as const,
    label: "Light",
    description: "The mark in ink on a white tile.",
    previewSrc: "/app-icons/codevalanche-app-icon-light.svg",
  }),
  Object.freeze({
    id: "blue" as const,
    label: "Blue",
    description: "The mark in white on the electric-blue tile.",
    previewSrc: "/app-icons/codevalanche-app-icon-blue.svg",
  }),
  Object.freeze({
    id: "midnight" as const,
    label: "Gradient",
    description: "The mark in the aurora gradient on the dark tile.",
    previewSrc: "/app-icons/codevalanche-app-icon-midnight.svg",
  }),
])

export function listCodevalancheAppIconOptions(): readonly CodevalancheAppIconOption[] {
  return CODEVALANCHE_APP_ICON_OPTIONS
}

function isCodevalancheAppIconId(value: unknown): value is CodevalancheAppIconId {
  return CODEVALANCHE_APP_ICON_OPTIONS.some((option) => option.id === value)
}

/**
 * Any unknown value lands on the shipped icon rather than on nothing.
 *
 * The defect this prevents is a stored id from a build that offered a tile this
 * one does not: an unresolved id would leave the running app with whatever icon
 * Electron last set, and the picker showing no selection at all.
 */
export function normalizeCodevalancheAppIconId(value: unknown): CodevalancheAppIconId {
  return isCodevalancheAppIconId(value) ? value : DEFAULT_CODEVALANCHE_APP_ICON_ID
}
