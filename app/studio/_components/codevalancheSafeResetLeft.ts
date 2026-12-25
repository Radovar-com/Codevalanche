/** Written by `safe_reset/clear_window.js`, before the page reads anything. */
export const CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY = "codevalanche-studio:safe-reset-left"

/** What the last Safe Reset could not delete, by name; empty when it deleted everything. */
export function readCodevalancheSafeResetLeft(): readonly string[] {
  try {
    const names: unknown = JSON.parse(localStorage.getItem(CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY) ?? "[]")
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : []
  } catch {
    return []
  }
}
