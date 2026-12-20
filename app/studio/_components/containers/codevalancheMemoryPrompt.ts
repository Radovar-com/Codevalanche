export type MemoryPromptOutcome = false
  | { readonly accepted: true; readonly admitted: "started" | "queued" }
  | { readonly accepted: false; readonly reason: string; readonly message?: string }

type MemoryPromptRequest = {
  workspaceId: string
  conversationId: string
  prompt: string
  response?: Promise<MemoryPromptOutcome>
}

const EVENT = "codevalanche-studio-memory-prompt"

/** Returns null if the coordinator's composer is not mounted. */
export function submitCoordinatorMemoryPrompt(input: Omit<MemoryPromptRequest, "response">): Promise<MemoryPromptOutcome> | null {
  if (typeof window === "undefined") return null
  const detail: MemoryPromptRequest = { ...input }
  window.dispatchEvent(new CustomEvent(EVENT, { detail }))
  return detail.response ?? null
}

/** Claim the request once, only for this exact workspace and conversation. */
export function listenForCoordinatorMemoryPrompt(input: {
  workspaceId: string
  conversationId: string
  submit(prompt: string): Promise<MemoryPromptOutcome>
}) {
  const receive = (event: Event) => {
    const detail = (event as CustomEvent<MemoryPromptRequest>).detail
    if (!detail || detail.response || detail.workspaceId !== input.workspaceId || detail.conversationId !== input.conversationId
      || typeof detail.prompt !== "string" || !detail.prompt.trim()) return
    detail.response = Promise.resolve().then(() => input.submit(detail.prompt))
  }
  window.addEventListener(EVENT, receive)
  return () => window.removeEventListener(EVENT, receive)
}
