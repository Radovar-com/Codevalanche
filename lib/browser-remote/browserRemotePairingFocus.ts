/** Return to the real opener, or its replacement after the pairing button's busy render. */
export function restoreBrowserRemotePairingFocus(input: {
  opener: HTMLElement | null
  scope: HTMLElement | null
  document: Document
  pairLabel: string
  connectionLabel: string
}): HTMLElement | null {
  const available = (element: HTMLElement | null): element is HTMLElement => {
    if (!element?.isConnected || element.matches(":disabled") || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    const style = element.ownerDocument.defaultView?.getComputedStyle(element)
    return style?.visibility !== "hidden" && style?.display !== "none" && element.getClientRects().length > 0
  }
  if (input.scope && !input.scope.isConnected && !available(input.opener)) return null
  const scoped = Array.from(input.scope?.querySelectorAll<HTMLButtonElement>("button") ?? [])
  const replacement = scoped.find(button => button.textContent?.trim() === input.pairLabel && available(button)) ?? null
  const connection = Array.from(input.document.querySelectorAll<HTMLButtonElement>("button"))
    .find(button => button.textContent?.trim() === input.connectionLabel && available(button)) ?? null
  const target = [input.opener, replacement, connection, ...scoped].find(available) ?? null
  target?.focus({ preventScroll: true })
  return target
}
