import type { projectCodevalancheStudioConversationReadModel } from "./containers/codevalancheStudioConversationProjection"

export function projectCodevalancheStudioComposerQuoteSources(
  visibleConversationTurns: ReturnType<typeof projectCodevalancheStudioConversationReadModel>["turns"],
) {
  return visibleConversationTurns.flatMap((turn) => {
    // Item 2: a piece of an answer that steered messages split is quoted from
    // the bubble it is shown in, under that bubble's id and words.
    if (turn.steerSegment && turn.role === "assistant") {
      return [{ messageId: turn.id, role: "assistant" as const, text: String(turn.body || "") }]
    }
    const localEntry = turn.localEntry
    if (localEntry && localEntry.role === "assistant") {
      return [{ messageId: localEntry.id, role: "assistant" as const, text: String(localEntry.body || "") }]
    }
    const serverEntry = turn.serverEntry
    if (serverEntry && serverEntry.kind === "agent") {
      return [{
        messageId: serverEntry.id,
        role: "assistant" as const,
        text: String(serverEntry.body || ""),
      }]
    }
    return []
  })
}
