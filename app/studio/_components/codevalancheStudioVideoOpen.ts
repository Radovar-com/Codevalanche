import { useSyncExternalStore } from "react"
import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { readCreatedConversation } from "../../../lib/generated/contracts/workspace-routes/chat-replies.ts"
import { codevalancheCreateWorkspaceConversationRequest } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import type { MixPlatform } from "../../../lib/desktop/video/model.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"

/** What the video editor opens on: an empty montage in one format, a saved montage, a file to bring in, or its own file window. */
export type StudioVideoStart =
  | { readonly format: MixPlatform }
  | { readonly projectId: string }
  | { readonly file: File }
  | { readonly pick: "file" }
type StudioVideoRequest = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly start: StudioVideoStart
  readonly at: number
}

/** A project that took longer than this to open must not surprise the person later. */
const EXPIRES_MS = 30_000

// Per window: the request waits for its conversation to be the one on screen.
let pending: StudioVideoRequest | null = null
const listeners = new Set<() => void>()
function write(next: StudioVideoRequest | null) {
  pending = next
  for (const listener of listeners) listener()
}

export const requestStudioVideoOpen = (request: Omit<StudioVideoRequest, "at">) => write({ ...request, at: Date.now() })

/** The request this conversation answers, once: it is gone after it is taken. */
export function takeStudioVideoOpen(workspaceId: string, conversationId: string): StudioVideoStart | null {
  const request = pending
  if (!request) return null
  if (Date.now() - request.at > EXPIRES_MS) { write(null); return null }
  if (request.workspaceId !== workspaceId || request.conversationId !== conversationId) return null
  write(null)
  return request.start
}

export function useStudioVideoRequest(): StudioVideoRequest | null {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => pending, () => null)
}

/**
 * A new video gets a conversation of its own, never the project's draft: the draft
 * takes another id with its first message, and the montage would stay behind on the old one.
 * The caller goes to the conversation this answers with. The editor opens there by itself.
 */
export async function startStudioVideo(input: { workspaceId: string; title: string; format: MixPlatform }): Promise<string> {
  const { workspaceId, title, format } = input
  const request = codevalancheCreateWorkspaceConversationRequest(workspaceId)
  const response = await codevalancheRouteFetch(request.path, { method: request.method,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ title, idempotencyKey: crypto.randomUUID() }) })
  const payload = readCreatedConversation(response.ok, await response.json(), { workspaceId }, response.status)
  const conversationId = payload.conversation?.id
  if (!response.ok || !conversationId) throw new CodevalancheStudioError("video_conversation_unavailable")
  requestStudioVideoOpen({ workspaceId, conversationId, start: { format } })
  return conversationId
}
