/**
 * THE QUEUE LEDGER FILES, READ AS FILES.
 *
 * Where a conversation's queue ledger lives (both spellings of its name) and
 * what a cheap look at the directory or the bytes can say about it. Nothing
 * here writes and nothing here decides: `workspacePromptQueue.ts` stays the
 * only writer and the only authority on what a queue holds. Every reader here
 * is a SCHEDULING HINT for a caller that would otherwise ask that authority
 * about every conversation it knows.
 */
import { createHash } from "node:crypto"
import type { Dirent } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"

export function normalizePromptQueueConversationId(conversationId: string) {
  const normalized = conversationId.trim()
  if (!normalized || normalized.length > 96) {
    throw new Error("workspace_prompt_queue_conversation_invalid")
  }
  return normalized
}

export function sanitizeLegacyConversationSegment(conversationId: string) {
  const normalized = conversationId.trim().replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 96)
  return normalized || "default"
}

export function buildConversationPathSegment(conversationId: string) {
  const canonical = normalizePromptQueueConversationId(conversationId)
  const hint = canonical.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 48) || "default"
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex")
  return `${hint}-${digest}`
}

/** The directory every queue ledger of this workspace lives in, through the same containment walk as a ledger path. */
export function resolvePromptQueueLedgerDirectory(workspaceRoot: string) {
  return path.dirname(resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, ".creator/prompt-queues/default.json"))
}

/**
 * WHICH CONVERSATIONS IN THIS WORKSPACE COULD POSSIBLY HOLD QUEUE WORK.
 *
 * A queue ledger file is written only by an intent — `readDocument` returns a
 * fresh empty document for a missing file and never creates one. So a
 * conversation with no file under `.creator/prompt-queues/` has no rows, no
 * claims and no steering reservations, and reading its snapshot can only ever
 * return the empty document. It is not free, though: each of those reads costs
 * one manifest resolution, the workspace containment probes that come with it
 * and one ledger read, which is what made the background wakeup walk the whole
 * profile (lane H101).
 *
 * One `readdir` per workspace answers the question for every conversation in it
 * at once. `null` means there is no such directory: this workspace has never
 * held queue work at all, and a caller may skip it whole.
 *
 * BOTH SPELLINGS COUNT. The legacy path is migrated on read
 * (`migrateLegacyQueueLedgerIfNeeded`), so a caller that recognised only the
 * hashed name would strand the rows a legacy-named file still holds.
 *
 * This is a HINT for scheduling, never an authority: it decides only whether a
 * snapshot is worth reading. Every claim, generation and sequence check stays
 * exactly where it is.
 */
export async function readWorkspacePromptQueueLedgerPresence(
  workspaceRoot: string,
): Promise<((conversationId: string) => boolean) | null> {
  const directory = resolvePromptQueueLedgerDirectory(workspaceRoot)
  let names: Set<string>
  try {
    names = new Set(await fs.readdir(/*turbopackIgnore: true*/ directory))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw error
  }
  if (!names.size) return null
  return (conversationId: string) => {
    const canonical = normalizePromptQueueConversationId(conversationId)
    return names.has(`${buildConversationPathSegment(canonical)}.json`)
      || names.has(`${sanitizeLegacyConversationSegment(canonical)}.json`)
  }
}

type WorkspacePromptQueueLedgerWorkHint = {
  /** Conversation id (as the ledger records it) -> whether its queue may hold anything. */
  conversations: Map<string, boolean>
  /**
   * A queue file this read cannot attribute to a conversation (unreadable, not
   * a plain file, no conversation id): only the authority can say what it is.
   */
  unattributed: boolean
}

/**
 * WHICH QUEUES IN THIS WORKSPACE MAY HOLD WORK, FROM THE BYTES ALONE (#65).
 *
 * `readWorkspacePromptQueueLedgerPresence` knows which conversations EVER
 * queued something; a ledger file outlives its rows, so on a profile that has
 * been used for weeks almost every project has files and almost none has work.
 * This reads those files as plain JSON (no manifest resolution, no schema, no
 * write) and says, per conversation, whether the queue authority could find
 * anything there: a row in any state (waiting, claimed, reserved by a Steer) or
 * a draft transfer in flight. Anything it cannot read or recognize counts as
 * "may hold work".
 *
 * With `conversationIds`, only those conversations' files are read (both
 * spellings); a conversation without a file is answered `false`.
 *
 * A SCHEDULING HINT, never an authority: `true` sends the wakeup to the
 * authority exactly as before; `false` only spares it a read that could find
 * nothing. `null`: no queue directory at all.
 */
export async function readWorkspacePromptQueueLedgerWorkHint(
  workspaceRoot: string,
  options: { conversationIds?: readonly string[] } = {},
): Promise<WorkspacePromptQueueLedgerWorkHint | null> {
  const directory = resolvePromptQueueLedgerDirectory(workspaceRoot)
  let entries: Dirent[]
  try {
    entries = await fs.readdir(/*turbopackIgnore: true*/ directory, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw error
  }
  const ledgers = entries.filter((entry) => entry.name.endsWith(".json"))
  const hint: WorkspacePromptQueueLedgerWorkHint = { conversations: new Map(), unattributed: false }
  const wanted = options.conversationIds
    ? new Map(options.conversationIds.flatMap((conversationId) => {
        const canonical = normalizePromptQueueConversationId(conversationId)
        hint.conversations.set(canonical, false)
        return [
          [`${buildConversationPathSegment(canonical)}.json`, canonical],
          [`${sanitizeLegacyConversationSegment(canonical)}.json`, canonical],
        ] as Array<[string, string]>
      }))
    : null
  for (const entry of ledgers) {
    const expected = wanted ? wanted.get(entry.name) : undefined
    if (wanted && expected === undefined) continue
    // A link or anything else that is not a plain file is the authority's to judge.
    const verdict = entry.isFile() ? await readLedgerFileWorkVerdict(path.join(directory, entry.name)) : null
    if (verdict && !verdict.mayHoldWork) continue
    const conversationId = expected ?? verdict?.conversationId ?? null
    if (conversationId) hint.conversations.set(conversationId, true)
    else hint.unattributed = true
  }
  return hint
}

/**
 * `null` when the bytes cannot be judged. An empty queue is one with no row in
 * any state and no draft transfer in flight; a materialized conversation's
 * origin needs nothing from a wakeup (its transfer is driven from the draft's
 * own ledger, which carries `draftTransfer` until it is done).
 */
async function readLedgerFileWorkVerdict(filePath: string): Promise<{ conversationId: string | null; mayHoldWork: boolean } | null> {
  let raw: unknown
  try {
    const source = await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
    if (!source.trim()) return null
    raw = JSON.parse(source)
  } catch (error) {
    // Gone between the listing and the read: it holds nothing now.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { conversationId: null, mayHoldWork: false }
    return null
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const document = raw as { conversationId?: unknown; rows?: unknown; draftTransfer?: unknown }
  const conversationId = typeof document.conversationId === "string" && document.conversationId.trim()
    ? document.conversationId.trim()
    : null
  const mayHoldWork = !Array.isArray(document.rows) || document.rows.length > 0 || Boolean(document.draftTransfer)
  return { conversationId, mayHoldWork }
}
