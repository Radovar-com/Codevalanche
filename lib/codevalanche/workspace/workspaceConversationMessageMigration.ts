import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import type { ZodType } from "zod"

import { writeFileAtomic, writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import {
  conversationMessageStoreGenerationDirectory,
  conversationMessageStoreKey,
  isConversationMessageStoreKey,
  sha256Hex,
} from "./workspaceConversationMessageJournal.ts"
import type {
  CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage,
  LegacyConversationMessagesDocument,
} from "./workspaceConversationMessages.ts"
import type { ConversationMessageStoreInput } from "./workspaceConversationMessageStore.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"

// R14 / REL-02: the single workspace ledger `.creator/conversation-messages.json`
// stays authoritative until every conversation it holds is durable in the
// per-conversation store. Only then is it replaced by a strict marker. The
// marker has no `messages` array, so a build that still reads the old format
// refuses it instead of rewriting it as an empty transcript.

type Message = CodevalancheWorkspaceConversationMessage
type LegacyMessageLedgerLocation = Pick<ConversationMessageStoreInput, "workspaceId" | "workspaceRoot">
export type { LegacyConversationMessagesDocument } from "./workspaceConversationMessages.ts"

const LEDGER_PATH = ".creator/conversation-messages.json"
const MARKER_FORMAT = "codevalanche.conversation-messages"

const ConversationMessageStoreMarkerSchema = z.object({
  format: z.literal(MARKER_FORMAT),
  v: z.literal(2),
  workspaceId: z.string().min(1),
  storeId: z.string().refine(isConversationMessageStoreKey),
  legacy: z.object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    bytes: z.number().int().positive(),
    backup: z.string().regex(/^\.creator\/conversation-messages\.v1-[a-f0-9]{64}\.json$/u),
  }).strict().nullable(),
}).strict()
export type ConversationMessageStoreMarker = z.infer<typeof ConversationMessageStoreMarkerSchema>

export type ConversationMessageStorageFormat =
  | { kind: "absent" }
  | { kind: "legacy"; document: LegacyConversationMessagesDocument; bytes: Buffer }
  | { kind: "store"; marker: ConversationMessageStoreMarker; recovered?: true }

// The original ledger's own lock custody (in-process key and cross-process
// file lock), opened with a pass-through document so the marker itself can be
// read under it. Its retention is never applied: this instance never writes.
const legacyLockCustody = createBoundedJsonLedger<unknown, unknown>({
  relativePath: LEDGER_PATH,
  entrySchema: z.unknown().optional() as ZodType<unknown>,
  max: 1,
  document: {
    schema: z.unknown().optional() as ZodType<unknown>,
    getEntries: () => [],
    build: () => null,
  },
})

export function createWorkspaceConversationMessageMigration(input: {
  parseLegacyDocument(value: unknown): LegacyConversationMessagesDocument
  /** Seeds one conversation, idempotently, before the marker is published. */
  seedConversation(input: ConversationMessageStoreInput & { messages: Message[] }): Promise<void>
  /** Storage-normalizes one conversation's legacy rows (the rule every ledger write applied). */
  normalizeLegacyConversation(messages: Message[]): Message[]
  normalizeConversationId(value?: string | null): string
}) {
  const ledgerPath = (workspace: LegacyMessageLedgerLocation) => resolveCodevalancheWorkspaceInternalMetadataPath(workspace.workspaceRoot, LEDGER_PATH)
  const legacyCache = new Map<string, { sha256: string; document: LegacyConversationMessagesDocument }>()

  async function readBytes(filePath: string) {
    try {
      return await fs.readFile(/*turbopackIgnore: true*/ filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
      throw error
    }
  }

  function classify(workspace: LegacyMessageLedgerLocation, filePath: string, bytes: Buffer | null): ConversationMessageStorageFormat {
    if (bytes === null) return { kind: "absent" }
    const source = bytes.toString("utf8")
    // A blank ledger holds no rows; the workspace ledger always read it as
    // empty and wrote over it. Refusing it would lock every conversation of
    // the workspace out of history with nothing to protect.
    if (source.trim() === "") return { kind: "absent" }
    let raw: unknown
    try {
      raw = JSON.parse(source) as unknown
    } catch (cause) {
      throw new Error("conversation_messages_ledger_malformed", { cause })
    }
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && ("v" in raw || "format" in raw)) {
      const parsed = ConversationMessageStoreMarkerSchema.safeParse(raw)
      if (!parsed.success) throw new Error("conversation_messages_ledger_unknown_format")
      if (parsed.data.workspaceId !== workspace.workspaceId) throw new Error("conversation_messages_ledger_workspace_mismatch")
      return { kind: "store", marker: parsed.data }
    }
    const sha256 = sha256Hex(bytes)
    const cached = legacyCache.get(filePath)
    if (cached?.sha256 === sha256) return { kind: "legacy", document: structuredClone(cached.document), bytes }
    let document: LegacyConversationMessagesDocument
    try {
      document = input.parseLegacyDocument(raw)
    } catch (cause) {
      throw new Error("conversation_messages_ledger_malformed", { cause })
    }
    legacyCache.delete(filePath)
    legacyCache.set(filePath, { sha256, document: structuredClone(document) })
    while (legacyCache.size > 16) legacyCache.delete(legacyCache.keys().next().value!)
    return { kind: "legacy", document, bytes }
  }

  /** Which format is authoritative now. Reads never migrate. */
  async function read(workspace: LegacyMessageLedgerLocation): Promise<ConversationMessageStorageFormat> {
    const filePath = ledgerPath(workspace)
    const current = classify(workspace, filePath, await readBytes(filePath))
    return current.kind === "absent" ? recoverLostMarker(workspace) : current
  }

  const emptyMarker = (workspace: LegacyMessageLedgerLocation) => ConversationMessageStoreMarkerSchema.parse({
    format: MARKER_FORMAT, v: 2, workspaceId: workspace.workspaceId,
    storeId: conversationMessageStoreKey(`conversation-messages-v2\u0000${workspace.workspaceId}\u0000empty`),
    legacy: null,
  })
  const legacyMarker = (workspace: LegacyMessageLedgerLocation, sha256: string, bytes: number) => ConversationMessageStoreMarkerSchema.parse({
    format: MARKER_FORMAT, v: 2, workspaceId: workspace.workspaceId,
    storeId: conversationMessageStoreKey(`conversation-messages-v2\u0000${workspace.workspaceId}\u0000${sha256}`),
    legacy: { sha256, bytes, backup: `.creator/conversation-messages.v1-${sha256}.json` },
  })

  /**
   * A lost marker (deleted, or blanked by a crash or a tool) over a store that
   * already holds a generation is NOT a new workspace: publishing the empty
   * generation over it would hide every durable message (Sol H1). The marker
   * is rebuilt only when exactly one generation exists and it is provably this
   * workspace's: its empty generation, or the one named by a legacy backup
   * whose bytes still hash to its name. Anything else is refused, unwritten.
   */
  async function recoverLostMarker(workspace: LegacyMessageLedgerLocation): Promise<ConversationMessageStorageFormat> {
    const storeRoot = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.workspaceRoot,
      path.posix.dirname(conversationMessageStoreGenerationDirectory(emptyMarker(workspace).storeId)))
    const generations = (await listDirectory(storeRoot)).filter(isConversationMessageStoreKey)
    if (generations.length === 0) return { kind: "absent" }
    const candidates = [emptyMarker(workspace)]
    const creator = path.dirname(ledgerPath(workspace))
    for (const name of await listDirectory(creator)) {
      const named = /^conversation-messages\.v1-([a-f0-9]{64})\.json$/u.exec(name)
      if (!named) continue
      const bytes = await readBytes(path.join(creator, name))
      if (bytes && sha256Hex(bytes) === named[1]) candidates.push(legacyMarker(workspace, named[1]!, bytes.byteLength))
    }
    const matching = candidates.filter((marker) => generations.includes(marker.storeId))
    if (generations.length === 1 && matching.length === 1) return { kind: "store", marker: matching[0]!, recovered: true }
    throw new Error("conversation_messages_marker_lost")
  }

  /**
   * The marker, migrating first if needed. Migration runs under the original
   * ledger's lock, so an old-format writer cannot append between the bytes it
   * copies and the marker that replaces them.
   */
  async function ensure(workspace: LegacyMessageLedgerLocation): Promise<ConversationMessageStoreMarker> {
    const unlocked = await read(workspace)
    if (unlocked.kind === "store" && !unlocked.recovered) return unlocked.marker
    return legacyLockCustody.withLockedDocument({
      ...workspace,
      reader: async () => {
        const filePath = ledgerPath(workspace)
        const bytes = await readBytes(filePath)
        const classified = classify(workspace, filePath, bytes)
        const current = classified.kind === "absent" ? await recoverLostMarker(workspace) : classified
        if (current.kind === "store") {
          // A recovered marker is published again, in the same single atomic write.
          if (current.recovered) await writeJsonFileAtomic(filePath, current.marker)
          return current.marker
        }
        const marker = await migrate(workspace, current)
        // The old format stays authoritative until this single atomic write.
        await writeJsonFileAtomic(filePath, marker)
        return marker
      },
    }).catch(async (error: unknown) => {
      // The pass-through custody parses JSON before the reader runs; refusals
      // keep this module's own codes.
      if (error instanceof SyntaxError) throw new Error("conversation_messages_ledger_malformed", { cause: error })
      throw error
    })
  }

  async function migrate(
    workspace: LegacyMessageLedgerLocation,
    current: Exclude<ConversationMessageStorageFormat, { kind: "store" }>,
  ): Promise<ConversationMessageStoreMarker> {
    if (current.kind === "absent") return emptyMarker(workspace)
    const sha256 = sha256Hex(current.bytes)
    // The store generation is named by the exact source bytes: a retry of the
    // same bytes resumes and verifies, changed bytes start a clean generation.
    const storeId = conversationMessageStoreKey(`conversation-messages-v2\u0000${workspace.workspaceId}\u0000${sha256}`)
    const backup = `.creator/conversation-messages.v1-${sha256}.json`
    await preserveLegacyBytes(resolveCodevalancheWorkspaceInternalMetadataPath(workspace.workspaceRoot, backup), current.bytes)
    const partitions = new Map<string, Message[]>()
    for (const message of current.document.messages) {
      const conversationId = input.normalizeConversationId(message.conversationId)
      const rows = partitions.get(conversationId) ?? []
      rows.push(message)
      partitions.set(conversationId, rows)
    }
    for (const [conversationId, messages] of partitions) {
      await input.seedConversation({ ...workspace, storeId, conversationId, messages: input.normalizeLegacyConversation(messages) })
    }
    return ConversationMessageStoreMarkerSchema.parse({
      format: MARKER_FORMAT, v: 2, workspaceId: workspace.workspaceId, storeId,
      legacy: { sha256, bytes: current.bytes.byteLength, backup },
    })
  }

  return { read, ensure }
}

async function listDirectory(directory: string): Promise<string[]> {
  try {
    return await fs.readdir(/*turbopackIgnore: true*/ directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return []
    throw error
  }
}

/** Byte-exact copy of the original ledger, verified by reading it back. */
async function preserveLegacyBytes(backupPath: string, bytes: Buffer) {
  let existing: Buffer | null = null
  try {
    existing = await fs.readFile(/*turbopackIgnore: true*/ backupPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }
  if (existing === null) {
    await writeFileAtomic(backupPath, bytes)
    existing = await fs.readFile(/*turbopackIgnore: true*/ backupPath)
  }
  if (!existing.equals(bytes)) throw new Error("conversation_messages_legacy_backup_mismatch")
}
