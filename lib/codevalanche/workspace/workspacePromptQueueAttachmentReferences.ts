/**
 * WHICH CHAT ATTACHMENTS PENDING QUEUE WORK STILL POINTS AT (defect #78).
 *
 * THE DEFECT. The 24 h expiry of `workspaceChatAttachmentsCore.ts` asked only
 * "unconsumed, and older than a day". A prompt WAITING in the queue is not
 * consumed until it runs, yet it holds its files by id, so a queue left paused
 * overnight lost them and the row failed with `attachment_not_found` the
 * moment it finally ran.
 *
 * WHAT COUNTS AS A REFERENCE. Every attachment id named by any row of any queue
 * ledger of the workspace, whatever the row's state: waiting, claimed before
 * its run started, or reserved by a Steer. The `draft-new` queue is a ledger
 * like the others, and a draft that became a conversation carries its rows in
 * that conversation's ledger, so reading the directory covers all of them. Both
 * spellings of a ledger name are read (the legacy one is migrated on read), and
 * the quarantined copy of a diverged legacy file is not (its name does not end
 * in `.json`; it is preserved evidence, not work). Recovery and Repeat requests
 * name attachments a run already consumed, which expiry never touches.
 *
 * ONE READ PER SWEEP. The expiry pass calls this once for all its candidates,
 * and not at all when it has none, so a quiet profile pays nothing.
 *
 * WHEN THE ANSWER IS NOT KNOWN. A ledger that is unreadable, not a queue
 * document, or a directory that does not hold still across the read proves
 * nothing about what is referenced, so nothing is spared less: every candidate
 * is kept, and one line says so per workspace until the ledgers read again.
 *
 * SCOPE. Plain JSON, no schema and no queue lock: this only reads, and the queue
 * authority (`workspacePromptQueue.ts`) stays the only writer. A queue document
 * the authority itself would refuse is "unknown" here too.
 */
import fs from "node:fs/promises"
import path from "node:path"

import { createLogger } from "../../observability/logger.ts"
import { resolvePromptQueueLedgerDirectory } from "./workspacePromptQueueLedgerFiles.ts"
import { isRecord } from "../../isRecord.ts"

const queueAttachmentReferenceLogger = createLogger("codevalanche.workspace.chat-attachment-queue-references")

const WORKSPACE_PROMPT_QUEUE_ATTACHMENT_REFERENCES_UNREADABLE_LOG_MESSAGE =
  "Kept chat attachments past their 24 h expiry because a prompt-queue ledger of this project could not be read."

/** One look at the directory is repeated at most this often before the answer is "unknown". */
const MAX_UNSETTLED_READS = 3

type WorkspacePromptQueueDirectoryEntry = { readonly name: string; readonly isFile: boolean }

/** The two file operations, as a seam: tests drive the settling rules without racing a real writer. */
export type WorkspacePromptQueueAttachmentReferenceIo = {
  readonly readdir: (directory: string) => Promise<readonly WorkspacePromptQueueDirectoryEntry[]>
  readonly readFile: (file: string) => Promise<string>
}

const realIo: WorkspacePromptQueueAttachmentReferenceIo = {
  readdir: async (directory) =>
    (await fs.readdir(/*turbopackIgnore: true*/ directory, { withFileTypes: true }))
      .map((entry) => ({ name: entry.name, isFile: entry.isFile() })),
  readFile: (file) => fs.readFile(/*turbopackIgnore: true*/ file, "utf8"),
}

type WorkspacePromptQueueAttachmentReferences =
  | { readonly kind: "ids"; readonly attachmentIds: ReadonlySet<string> }
  | { readonly kind: "unreadable"; readonly reason: string; readonly ledger: string | null }

class UnreadableLedger extends Error {
  readonly ledger: string | null
  constructor(reason: string, ledger: string | null) {
    super(reason)
    this.ledger = ledger
  }
}

class LedgerDirectoryChanged extends Error {}

/** `null`: there is no queue directory, so nothing was ever queued in this project. */
async function listLedgerFiles(directory: string, io: WorkspacePromptQueueAttachmentReferenceIo): Promise<string[] | null> {
  let entries: readonly WorkspacePromptQueueDirectoryEntry[]
  try {
    entries = await io.readdir(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw new UnreadableLedger(`directory_unreadable:${code ?? "unknown"}`, null)
  }
  const names: string[] = []
  for (const entry of entries) {
    if (!entry.name.endsWith(".json")) continue
    // A link or a directory under a ledger's name is the authority's to judge, not ours to skip.
    if (!entry.isFile) throw new UnreadableLedger("not_a_plain_file", entry.name)
    names.push(entry.name)
  }
  return names.sort()
}

function collectLedgerAttachmentIds(name: string, source: string, into: Set<string>) {
  let document: unknown
  try {
    document = JSON.parse(source)
  } catch {
    throw new UnreadableLedger("invalid_json", name)
  }
  if (!isRecord(document) || !Array.isArray(document.rows)) throw new UnreadableLedger("not_a_queue_document", name)
  for (const row of document.rows) {
    const attachments = isRecord(row) && isRecord(row.payload) ? row.payload.attachments : undefined
    if (!Array.isArray(attachments)) throw new UnreadableLedger("unrecognized_row", name)
    for (const attachment of attachments) {
      if (!isRecord(attachment)) throw new UnreadableLedger("unrecognized_attachment", name)
      const id = attachment.id
      // A file still uploading has no id yet; it cannot be an expiry candidate.
      if (id === null || id === undefined) continue
      if (typeof id !== "string") throw new UnreadableLedger("unrecognized_attachment_id", name)
      if (id) into.add(id)
    }
  }
}

/**
 * Every attachment id the workspace's queue ledgers name, from one settled read:
 * the directory is listed before and after the files are read, and a listing
 * that moved (a draft transfer publishing its target, a legacy ledger migrated
 * away) is read again, so rows that moved between two files are in one of them.
 */
async function readWorkspacePromptQueueReferencedAttachmentIds(
  workspaceRoot: string,
  io: WorkspacePromptQueueAttachmentReferenceIo = realIo,
): Promise<WorkspacePromptQueueAttachmentReferences> {
  try {
    const directory = resolvePromptQueueLedgerDirectory(workspaceRoot)
    for (let attempt = 0; attempt < MAX_UNSETTLED_READS; attempt += 1) {
      try {
        const before = await listLedgerFiles(directory, io)
        if (before === null) return { kind: "ids", attachmentIds: new Set() }
        const attachmentIds = new Set<string>()
        for (const name of before) {
          let source: string
          try {
            source = await io.readFile(path.join(directory, name))
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new LedgerDirectoryChanged()
            throw new UnreadableLedger(`ledger_unreadable:${(error as NodeJS.ErrnoException).code ?? "unknown"}`, name)
          }
          collectLedgerAttachmentIds(name, source, attachmentIds)
        }
        const after = await listLedgerFiles(directory, io)
        if (after !== null && after.length === before.length && after.every((name, index) => name === before[index])) {
          return { kind: "ids", attachmentIds }
        }
      } catch (error) {
        if (!(error instanceof LedgerDirectoryChanged)) throw error
      }
    }
    return { kind: "unreadable", reason: "changed_while_reading", ledger: null }
  } catch (error) {
    if (error instanceof UnreadableLedger) return { kind: "unreadable", reason: error.message, ledger: error.ledger }
    return { kind: "unreadable", reason: "unexpected_error", ledger: null }
  }
}

// On `globalThis` because Next gives routes and the sidecar's scheduler their own copy of a
// module, and "once" is per process and project, not per copy.
type QueueAttachmentReferenceWarningGlobal = typeof globalThis & {
  __codevalancheChatAttachmentQueueReferenceWarned?: Set<string>
}

function warnedWorkspaceRoots() {
  const scope = globalThis as QueueAttachmentReferenceWarningGlobal
  return scope.__codevalancheChatAttachmentQueueReferenceWarned ??= new Set<string>()
}

/**
 * The expiry candidates that no pending queue work references, from one read of
 * the ledgers. When the references cannot be determined, none of them: they all
 * stay, and the first time it happens for a project (and again only after its
 * ledgers read cleanly in between) one line says why.
 */
export async function selectChatAttachmentsNoQueuedWorkReferences<TAttachment extends { readonly id: string }>(input: {
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly candidates: readonly TAttachment[]
  /** Test seams: the file operations and the one line. */
  readonly io?: WorkspacePromptQueueAttachmentReferenceIo
  readonly warn?: (fields: { workspaceId: string; reason: string; ledger: string | null }) => void
}): Promise<TAttachment[]> {
  if (input.candidates.length === 0) return []
  const references = await readWorkspacePromptQueueReferencedAttachmentIds(input.workspaceRoot, input.io)
  const warned = warnedWorkspaceRoots()
  const key = path.resolve(input.workspaceRoot)
  if (references.kind === "unreadable") {
    if (!warned.has(key)) {
      warned.add(key)
      const fields = { workspaceId: input.workspaceId, reason: references.reason, ledger: references.ledger }
      try {
        if (input.warn) input.warn(fields)
        else queueAttachmentReferenceLogger.warn(fields, WORKSPACE_PROMPT_QUEUE_ATTACHMENT_REFERENCES_UNREADABLE_LOG_MESSAGE)
      } catch {
        // A log line is never allowed to cost the attachments their protection.
      }
    }
    return []
  }
  warned.delete(key)
  return input.candidates.filter((attachment) => !references.attachmentIds.has(attachment.id))
}
