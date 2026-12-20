export function installConnectionWizardTiming() {
  const state = { started: 0, ready: 0 }
  ;(window as unknown as Window & { __playlistIWizardTiming: typeof state }).__playlistIWizardTiming = state
  const markClick = (event: MouseEvent) => {
    if (!(event.target instanceof Element) || !event.target.closest('[data-testid="settings-ai-add"]')) return
    state.started = performance.now()
    document.removeEventListener('click', markClick, true)
  }
  document.addEventListener('click', markClick, true)
  const observer = new MutationObserver(() => {
    if (!state.started || !document.querySelector('[data-testid="ai-connection-offer-group-api_key"] button')) return
    state.ready = performance.now()
    observer.disconnect()
  })
  observer.observe(document.body, { childList: true, subtree: true })
}
