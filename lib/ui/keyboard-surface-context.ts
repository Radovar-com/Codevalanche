import { buildCodevalancheKeyboardContext, type CodevalancheKeyboardContext } from './keyboard-keymap.ts'

type SurfaceState = Pick<CodevalancheKeyboardContext, 'sidePanelOpen' | 'paletteOpen'>
const surfaces = new WeakMap<object, SurfaceState>()

/** Shell owns these flags; focus is always read from the document at keydown. */
export function publishCodevalancheKeyboardSurfaceContext(document: object, state: SurfaceState): () => void {
  const snapshot = Object.freeze({ ...state })
  surfaces.set(document, snapshot)
  return () => { if (surfaces.get(document) === snapshot) surfaces.delete(document) }
}

export function readCodevalancheKeyboardSurfaceContext(document: Pick<Document, 'activeElement'>): CodevalancheKeyboardContext {
  return buildCodevalancheKeyboardContext({ ...surfaces.get(document), activeElement: document.activeElement })
}

/** Every global consumer leaves locally or globally claimed events alone. */
export function isCodevalancheKeyboardCommandAvailable(event: { readonly defaultPrevented?: boolean }): boolean {
  return event.defaultPrevented !== true
}

/**
 * True while an input method (Japanese, Chinese, Korean...) owns the key. WebKit
 * -- the macOS app's WKWebView -- ends the composition BEFORE the keydown of the
 * Enter that picks a candidate, so that keydown reads isComposing=false; its
 * keyCode is still 229, the "IME is processing" code every engine reports.
 */
export function isCodevalancheKeyboardCompositionActive(event: {
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number }
}): boolean {
  return event.isComposing === true || event.nativeEvent?.isComposing === true
    || event.keyCode === 229 || event.nativeEvent?.keyCode === 229
}
