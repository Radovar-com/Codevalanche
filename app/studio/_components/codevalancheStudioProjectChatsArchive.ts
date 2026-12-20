/**
 * Lot G — G1 (UI-11 🟡): ARCHIVE A PROJECT'S CHATS -- ONLY ONCE THE PERSON SAID YES.
 *
 * The project menu's "Archive chats" used to do this the moment it was
 * clicked; it now asks first (the project's Remove confirmation, in
 * `CodevalancheStudioConversationSidebar.tsx`), and this runs from its
 * Confirm. Every chat of the project is archived, an old "General" included. Each request
 * is let finish: a refusal no longer stops the others half-way without saying
 * which, and the caller learns how many could not be archived.
 */
export async function archiveCodevalancheStudioProjectChats(input: {
  workspaceId: string
  listConversations: (workspaceId: string) => Promise<ReadonlyArray<{ readonly id: string }>>
  archiveConversation: (conversationId: string) => Promise<unknown>
}): Promise<{ archived: number; failed: number }> {
  const conversations = await input.listConversations(input.workspaceId)
  const results = await settleCodevalancheStudioProjectChatMutations(
    conversations,
    (conversation) => input.archiveConversation(conversation.id),
  )
  const failed = results.filter((result) => result.status === "rejected").length
  return { archived: results.length - failed, failed }
}

/** Leave the browser's remaining HTTP connections available to Send and Stop. */
export async function settleCodevalancheStudioProjectChatMutations<Item>(
  items: readonly Item[],
  mutate: (item: Item) => Promise<unknown>,
): Promise<PromiseSettledResult<unknown>[]> {
  const results: PromiseSettledResult<unknown>[] = new Array(items.length)
  let nextIndex = 0
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex++
      try {
        results[index] = { status: "fulfilled", value: await mutate(items[index]!) }
      } catch (reason) {
        results[index] = { status: "rejected", reason }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, items.length) }, worker))
  return results
}
