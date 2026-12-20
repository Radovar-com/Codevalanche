/**
 * The interface font: the operating system's own UI stack.
 *
 * No font file ships with the app, which keeps the release build
 * deterministic and offline. The class sets `--font-codevalanche`
 * (`app/globals.css`), the first entry of the brand font stack.
 */
export const codevalancheFont = {
  variable: "font-codevalanche-system",
} as const
