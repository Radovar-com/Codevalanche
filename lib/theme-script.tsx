// Runs synchronously before React hydration. The complete token map is applied
// by codevalancheAppearanceRuntime as the client module loads; this bootstrap owns
// the resolved root state so the browser never first paints the wrong mode or
// advertises a different pack than the one runtime will project.

import { CODEVALANCHE_THEME_BOOT_SCRIPT } from "./theme-script-source.ts"

// `nonce` is this request's CSP nonce (S1-CSP): the page's policy refuses an
// inline script without it.
export function ThemeScript({ nonce }: { nonce?: string } = {}) {
  const script = CODEVALANCHE_THEME_BOOT_SCRIPT

  return <script nonce={nonce} dangerouslySetInnerHTML={{ __html: script }} />
}
