"use client"

/**
 * The native menu talks to the CURRENT Studio, not the one that mounted.
 *
 * WHAT WAS WRONG. The shell subscribed once, in an effect with an empty
 * dependency list, passing the handler function value from the FIRST render:
 *
 *     useEffect(() => desktopBridge.onMenuAction(handleMenuAction), [])
 *
 * That closure captured the first render's state forever. Concretely, months
 * after the window opened, "View → Terminal" still opened the terminal at the
 * location the preferences held at mount (a later Settings change was
 * invisible to it), "File → Open folder" still saw `isOpeningFolder === false`
 * so its busy guard could never fire, and "Toggle side panel" still read the
 * first render's `isSidePanelOpen`. The menu was answering with a photograph of
 * the app.
 *
 * WHY A REF AND NOT A DEPENDENCY LIST. Re-subscribing whenever the handler
 * changes would tear down and re-register the native listener on nearly every
 * render — the bridge is a real IPC subscription, not a DOM listener, and
 * churning it risks dropping an action that arrives mid-swap. One durable
 * registration reading a ref that is refreshed every render gives the menu the
 * live handler with exactly one subscription.
 *
 * This lives in its own module so the seam is testable without React: the ref
 * is just an object with a `current`, and the bridge is just an object with
 * `onMenuAction`.
 */
export type CodevalancheStudioDesktopMenuBridge = {
  onMenuAction?: (callback: (action: string) => void) => () => void
}

export type CodevalancheStudioDesktopMenuHandlerRef = {
  current: (action: string) => void
}

/**
 * Registers ONE listener that always dispatches through `handlerRef.current`.
 *
 * Returns the bridge's own unsubscribe, or `undefined` when there is no menu
 * bridge at all (a browser tab, or a desktop shell that did not install one) —
 * which the caller returns from its effect unchanged.
 */
export function subscribeCodevalancheStudioDesktopMenuActions(input: {
  bridge: CodevalancheStudioDesktopMenuBridge | undefined | null
  handlerRef: CodevalancheStudioDesktopMenuHandlerRef
}): (() => void) | undefined {
  const onMenuAction = input.bridge?.onMenuAction
  if (typeof onMenuAction !== "function") return undefined
  return onMenuAction.call(input.bridge, (action: string) => {
    input.handlerRef.current(action)
  })
}
