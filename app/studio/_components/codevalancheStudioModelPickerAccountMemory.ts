/**
 * Per-conversation memory of the picker's managed-account choices.
 *
 * The account is part of the selection (owner verdict 2026-08-18), so it has
 * to be remembered exactly the way the model is: per conversation. It was not.
 * `chatModelAccountSelections` was one flat driver→connection map on the
 * container, which meant choosing Personal in one conversation silently moved
 * the other conversations to Personal too — the same defect the owner reported
 * for the MODEL on 2026-09-02 ("picking a model in one conversation changed it
 * in a second one"), one dimension over.
 *
 * Identity is load-bearing here. The container feeds the map straight into
 * `applyCodevalancheStudioModelAccountSelections`, whose whole
 * single-account-world guarantee is that an empty selection returns the SAME
 * options array. A fresh `{}` per render would defeat that on every render, so
 * `readCodevalancheStudioModelAccountSelections` returns one frozen shared
 * empty map, and `rememberCodevalancheStudioModelAccountSelections` returns the
 * SAME memory object when nothing actually changed.
 */

export type CodevalancheStudioModelAccountSelections = Readonly<Record<string, string>>

export type CodevalancheStudioModelAccountMemory =
  Readonly<Record<string, CodevalancheStudioModelAccountSelections>>

/** One shared empty map, so "no choices here" is referentially stable. */
export const EMPTY_CODEVALANCHE_STUDIO_MODEL_ACCOUNT_SELECTIONS: CodevalancheStudioModelAccountSelections =
  Object.freeze({})

export function readCodevalancheStudioModelAccountSelections(
  memory: CodevalancheStudioModelAccountMemory,
  conversationKey: string,
): CodevalancheStudioModelAccountSelections {
  return memory[conversationKey] ?? EMPTY_CODEVALANCHE_STUDIO_MODEL_ACCOUNT_SELECTIONS
}

export function rememberCodevalancheStudioModelAccountSelections(
  memory: CodevalancheStudioModelAccountMemory,
  conversationKey: string,
  selections: CodevalancheStudioModelAccountSelections,
): CodevalancheStudioModelAccountMemory {
  const current = readCodevalancheStudioModelAccountSelections(memory, conversationKey)
  if (current === selections) return memory
  // An empty map for a conversation that has no entry is not a change: writing
  // it would allocate a new memory object on every render that reads an
  // untouched conversation.
  if (!Object.hasOwn(memory, conversationKey) && Object.keys(selections).length === 0) return memory
  return { ...memory, [conversationKey]: selections }
}

/**
 * Drop one conversation's choices — used when a conversation is discarded, so
 * a recycled draft id cannot inherit the previous conversation's account.
 * Returns the SAME memory when there is nothing to forget.
 */
export function forgetCodevalancheStudioModelAccountSelections(
  memory: CodevalancheStudioModelAccountMemory,
  conversationKey: string,
): CodevalancheStudioModelAccountMemory {
  if (!Object.hasOwn(memory, conversationKey)) return memory
  const next: Record<string, CodevalancheStudioModelAccountSelections> = { ...memory }
  delete next[conversationKey]
  return next
}
