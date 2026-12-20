/**
 * What the conversation's own record says about its content.
 *
 * Two reads that agree on this are the same conversation; anything else is a
 * new read. `absent` is deliberately a value rather than a null: a conversation
 * whose record cannot be read is cached under a key that a readable record can
 * never collide with.
 *
 * WHY IT LIVES IN `lib`. It was a client-side helper in
 * `app/studio/_components/containers/studioConversationResource.ts`, which the
 * conversation route imported. Lane P1 moved the page's assembly into the
 * workspace layer, and the page must carry the revision it was cut from — so
 * the server would have had to import from `app/studio`, or keep a second copy
 * of this join. It is one function with one definition; the studio resource
 * re-exports this one under its original name, so no caller moved.
 */
export function buildCodevalancheStudioConversationRevision(
  conversation: {
    updatedAt?: string | null
    lastActivityOrder?: string | number | null
    lastRunId?: string | null
  } | null | undefined,
): string {
  if (!conversation) return "absent"
  return [
    conversation.updatedAt ?? "",
    conversation.lastActivityOrder ?? "",
    conversation.lastRunId ?? "",
  ].join("~")
}
