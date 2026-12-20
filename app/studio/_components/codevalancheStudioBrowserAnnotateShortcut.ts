/**
 * Annotation wave 1 (Maintainer, 17 Dec 2026): the `browser-annotate` shortcut.
 *
 * The Studio keyboard (the shell) and the page itself, through its overlay
 * (`toggle_annotate`), both ask the Browser panel to switch annotate mode.
 * The panel answers by cancelling the event, so the shell knows the key was
 * used; with no Browser panel open nothing happens and the key is left alone.
 */
export const CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT = "codevalanche-studio-browser-annotate"

export function requestCodevalancheStudioBrowserAnnotate(target: EventTarget = window): boolean {
  const request = new CustomEvent(CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT, { cancelable: true })
  return !target.dispatchEvent(request)
}
