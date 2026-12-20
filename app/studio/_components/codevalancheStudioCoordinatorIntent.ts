/**
 * One owner click = one intent = one `requestId` (contract INTERFATA-B-C.md §2, B4/T10): when the request of a
 * click fails (the answer never came back, the engine was busy), pressing again for the same task revision is the
 * same intent and reuses its id, so an engine that already applied it answers with the first result instead of
 * doing it twice. A success settles the intent; a newer revision is a new intent.
 */
const open = new Map<string, string>()

export function codevalancheStudioIntentKey(parts: { workspaceId: string; assignmentId: string; revision: number; action: string }): string {
  return JSON.stringify([parts.workspaceId, parts.assignmentId, parts.revision, parts.action])
}

/** Runs one owner action under its intent's id; the id is kept until the action succeeds. */
export async function runCodevalancheStudioIntent<T>(key: string, send: (requestId: string) => Promise<T>): Promise<T> {
  let requestId = open.get(key)
  if (!requestId) { requestId = crypto.randomUUID(); open.set(key, requestId) }
  const answer = await send(requestId)
  open.delete(key)
  return answer
}
