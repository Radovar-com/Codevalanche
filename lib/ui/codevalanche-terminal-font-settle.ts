/**
 * Wait for a terminal font to settle without allowing a bad or remote font to
 * strand xterm's resize recovery. xterm measures and caches glyphs eagerly, so
 * the caller refits after this promise resolves to replace fallback metrics.
 */

const DEFAULT_CODEVALANCHE_TERMINAL_FONT_LOAD_TIMEOUT_MS = 2_000

export async function waitForCodevalancheTerminalFontReady(input: {
  readonly fontFamily: string
  readonly fontSize: number
  readonly timeoutMs?: number
}): Promise<void> {
  if (typeof document === "undefined") return
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts
  if (!fonts || typeof fonts.load !== "function") return

  const fontFamily = input.fontFamily.trim()
  if (!fontFamily) return

  let timeoutId: ReturnType<typeof globalThis.setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timeoutId = globalThis.setTimeout(
      resolve,
      input.timeoutMs ?? DEFAULT_CODEVALANCHE_TERMINAL_FONT_LOAD_TIMEOUT_MS,
    )
  })

  try {
    await Promise.race([
      Promise.resolve(fonts.load(`${input.fontSize}px ${fontFamily}`)).then(() => undefined),
      timeout,
    ])
  } catch {
    // Refit anyway. An unavailable font must not leave the terminal at stale
    // fallback dimensions or prevent a later resize from recovering it.
  } finally {
    if (timeoutId !== undefined) globalThis.clearTimeout(timeoutId)
  }
}
