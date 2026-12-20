/**
 * Audit UI-04 (26 Sep 2026): the inline script that puts the durable renderer
 * preferences back into `localStorage` before anything on the page reads them.
 *
 * Every boot has a new origin, so `localStorage` starts empty. The Studio
 * layout renders this script ahead of its content; it runs while the page is
 * parsed, before React hydrates, so every existing reader finds its value where
 * it always looked. A key the page already holds is left alone (the same-boot
 * copy is never older). When something was put back, the appearance boot
 * script runs again, so the first paint uses the kept theme rather than the
 * default one.
 *
 * Pure: a string built from data, like `theme-script-source.ts`.
 */

import { CODEVALANCHE_THEME_BOOT_SCRIPT } from "../../theme-script-source.ts"
import {
  isStudioDurableRendererPreferenceKey,
  STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS,
} from "./studioUiStateDocument.ts"

export function buildStudioDurableRendererPreferencesSeedScript(
  preferences: Readonly<Record<string, unknown>>,
): string | null {
  const kept: Record<string, string> = {}
  for (const [key, value] of Object.entries(preferences)) {
    if (!isStudioDurableRendererPreferenceKey(key)) continue
    if (typeof value !== "string" || value.length > STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS) continue
    kept[key] = value
  }
  if (Object.keys(kept).length === 0) return null
  // Inline in HTML: nothing in the data may close the script element or end a
  // JavaScript line.
  const data = JSON.stringify(kept)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
  return `(function(){var seeded=false;try{var p=${data};for(var k in p){if(Object.prototype.hasOwnProperty.call(p,k)&&localStorage.getItem(k)===null){localStorage.setItem(k,p[k]);seeded=true;}}}catch(e){}if(seeded){${CODEVALANCHE_THEME_BOOT_SCRIPT}}})();`
}
