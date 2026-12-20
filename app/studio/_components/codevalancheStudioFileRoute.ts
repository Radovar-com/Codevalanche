/**
 * The ONE place a `/studio` file route is spelled.
 *
 * WHAT WAS WRONG. Four near-identical `buildStudioCodePathHref` copies and four
 * `router.push` calls in the file editor all built
 * `/studio?workspaceId=…&path=…&tab=code` and left `conversationId` OFF. That
 * is not a cosmetic omission: `resolveCodevalancheStudioConversationRoute`
 * treats a missing conversation id as "pick one for me" and falls back to
 * `default` or the first conversation in the list. So clicking a file link in
 * the transcript of conversation C — or saving, deleting, or closing a file
 * while C was open — could land the user in a DIFFERENT conversation, with the
 * one they were reading no longer on screen.
 *
 * A file is opened FROM somewhere. Carrying that somewhere is the difference
 * between navigating and being moved.
 *
 * `conversationId` is nullable rather than required because a genuinely
 * conversation-less surface must be able to say so out loud instead of
 * inventing an id; every caller that has one is expected to pass it, and the
 * suite pins the ones that do.
 */
export function buildCodevalancheStudioFileRoute(input: {
  workspaceId: string
  /** The conversation the user is reading. Omitted only where there is none. */
  conversationId?: string | null
  path?: string | null
  tab?: "code" | "preview" | null
}): string {
  const parts = [`workspaceId=${encodeURIComponent(input.workspaceId)}`]
  const conversationId = input.conversationId?.trim()
  if (conversationId) parts.push(`conversationId=${encodeURIComponent(conversationId)}`)
  const filePath = input.path
  if (filePath) parts.push(`path=${encodeURIComponent(filePath)}`)
  if (input.tab) parts.push(`tab=${input.tab}`)
  // encodeURIComponent, not URLSearchParams: the previous hand-written spellings
  // all used it, and it encodes a space as %20 rather than +, so the wire form
  // of every existing link is byte-identical.
  return `/studio?${parts.join("&")}`
}
