"use client"
import { AssistantMessageBody } from "./CodevalancheStudioChatMessageBody"
import type { CodevalancheStudioChatMessageStatusPresentation } from "./chatTimelineModel"

const NO_STATUS: CodevalancheStudioChatMessageStatusPresentation = Object.freeze({ status: null, label: "", description: "" })

/**
 * Words an agent or the coordinator wrote, shown inside a card (16 Nov 2026).
 * They are an answer, so they are drawn by the answer's own renderer: the
 * same headings, lists, code and links as in a chat, at the same size. A
 * card used to show them as raw text, asterisks and backticks included.
 */
export function CodevalancheStudioQuotedAnswer(input: { id: string; body: string; workspaceId: string; conversationId: string | null }) {
  return <AssistantMessageBody messageId={`quoted-${input.id}`} body={input.body} workspaceId={input.workspaceId}
    conversationId={input.conversationId} statusPresentation={NO_STATUS} />
}
