let cancelPrevious: (() => void) | undefined

/** One explicit sidebar command, bounded while its actual conversation mounts. */
export function focusCodevalancheStudioCoordinatorModelPicker(workspaceId: string, conversationId: string): void {
  cancelPrevious?.()
  let observer: MutationObserver | undefined, timeout: ReturnType<typeof setTimeout> | undefined
  const stop = () => { observer?.disconnect(); if (timeout !== undefined) clearTimeout(timeout); if (cancelPrevious === stop) cancelPrevious = undefined }
  cancelPrevious = stop
  const open = () => {
    const host = Array.from(document.querySelectorAll<HTMLElement>("[data-codevalanche-chat-workspace]"))
      .find(node => node.dataset.codevalancheChatWorkspace === workspaceId && node.dataset.codevalancheChatConversation === conversationId && node.getClientRects().length)
    const trigger = host?.querySelector<HTMLButtonElement>("[data-codevalanche-model-picker-trigger]")
    if (!trigger || trigger.disabled) return false
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click()
    stop(); return true
  }
  if (open()) return
  observer = new MutationObserver(open)
  observer.observe(document.body, { subtree: true, childList: true, attributes: true,
    attributeFilter: ["data-codevalanche-chat-workspace", "data-codevalanche-chat-conversation", "disabled", "hidden", "class"] })
  timeout = setTimeout(stop, 5000)
}
