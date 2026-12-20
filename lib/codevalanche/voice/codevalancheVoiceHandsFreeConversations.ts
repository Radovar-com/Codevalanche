/**
 * Which conversations are in hands-free voice mode right now.
 *
 * A turn started in one of them is a hands-free turn: it carries the hidden
 * voice instruction (`codevalancheVoiceSpokenReply.ts`) to whatever route the
 * conversation runs on. The voice hook holds the mark while voice mode is on;
 * the run start reads it at the moment the turn leaves for the harness, so a
 * message typed while hands-free is on is answered for the ear as well.
 *
 * Keys are the voice mode's owner ids, `${workspaceId}:${conversationId}`.
 */

const marks = new Map<string, number>()

/** Only numeric playback coordinates, never the text or a run identifier. */
export type VoicePlaybackPlace = { readonly part: number; readonly words: number }

export function withVoicePlaybackPlace(prompt: string, place?: VoicePlaybackPlace): string {
  if (!place || prompt.trimStart().startsWith("/") || !Number.isSafeInteger(place.part)
    || !Number.isSafeInteger(place.words) || place.words < 1 || place.part < 1) return prompt
  return `${prompt}\n\n[Playback of your last reply stopped near word ${place.words} of spoken block ${place.part}.]`
}

export function codevalancheVoiceHandsFreeConversationKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}:${conversationId}`
}

/** Marks a conversation hands-free until the returned release is called. */
export function markCodevalancheVoiceHandsFreeConversation(key: string): () => void {
  marks.set(key, (marks.get(key) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const count = (marks.get(key) ?? 1) - 1
    if (count > 0) marks.set(key, count)
    else marks.delete(key)
  }
}

/**
 * Whether a turn for this workspace goes to a hands-free conversation. A new
 * task becomes a real conversation as its first message is sent, so the
 * conversation the message was written in counts as well as the one it runs in.
 *
 * `conversationKeys`: keys already built (`workspaceId:conversationId`), for
 * the place the message was WRITTEN in. By the time a new conversation's first
 * run starts, its draft carries the id of the conversation it became, so both
 * ids above name the new one and the mark, still held under the draft's key,
 * was missed: the first thing said in a new conversation went out as a typed
 * message and was answered with no voice (owner, 10 Nov 2026).
 */
export function isCodevalancheVoiceHandsFreeConversation(input: {
  workspaceId: string | null | undefined
  conversationIds: readonly (string | null | undefined)[]
  conversationKeys?: readonly (string | null | undefined)[]
}): boolean {
  const workspaceId = input.workspaceId?.trim()
  if (!workspaceId || marks.size === 0) return false
  return input.conversationIds.some(conversationId =>
    Boolean(conversationId?.trim()) && marks.has(codevalancheVoiceHandsFreeConversationKey(workspaceId, conversationId!.trim())))
    || (input.conversationKeys ?? []).some(key => Boolean(key?.startsWith(`${workspaceId}:`)) && marks.has(key!))
}
