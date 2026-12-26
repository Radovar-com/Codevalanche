import {
  CODEVALANCHE_THEME_VARIANTS,
  DEFAULT_CODEVALANCHE_THEME_STATE,
  setCodevalancheThemeCodeThemeId,
  type CodevalancheThemeState,
} from "./theme-state.ts"

/**
 * The appearance an installation starts on, before the person chooses one.
 *
 * New installations start on Onyx (Maintainer, 22 Dec 2026). The desktop shell
 * decides once, at the first launch, and defines `codevalancheDefaultTheme` in
 * every window (`desktop/src-tauri/src/default_theme.rs`). Without it this is a
 * profile from before that version, or a browser: Codevalanche's own palette.
 */
const ONYX_THEME_STATE: CodevalancheThemeState = CODEVALANCHE_THEME_VARIANTS.reduce(
  (state, variant) => setCodevalancheThemeCodeThemeId(state, variant, "onyx"),
  DEFAULT_CODEVALANCHE_THEME_STATE,
)

export function codevalancheInstallDefaultThemeState(): CodevalancheThemeState {
  return Reflect.get(globalThis, "codevalancheDefaultTheme") === "onyx"
    ? ONYX_THEME_STATE
    : DEFAULT_CODEVALANCHE_THEME_STATE
}
