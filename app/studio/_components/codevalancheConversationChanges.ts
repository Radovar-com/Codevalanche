const CHANNEL = "codevalanche-conversation-changes-v1"
let channel: BroadcastChannel | null = null
let subscribers = 0

export function observeConversationChangesAcrossWindows(): () => void {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return () => {}
  subscribers += 1
  if (!channel) {
    channel = new BroadcastChannel(CHANNEL)
    channel.onmessage = event => {
      const workspaceId = event.data?.workspaceId
      if (typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 256) return
      window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", { detail: { remoteWorkspaceId: workspaceId } }))
    }
  }
  return () => {
    subscribers -= 1
    if (subscribers === 0) { channel?.close(); channel = null }
  }
}

export function publishConversationChangeAcrossWindows(workspaceId: string): void {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return
  try {
    if (channel) channel.postMessage({ workspaceId })
    else {
      const sender = new BroadcastChannel(CHANNEL)
      sender.postMessage({ workspaceId })
      sender.close()
    }
  } catch {
    // The durable server state remains authoritative if the channel is unavailable.
  }
}
