import { z } from "zod"

import {
  ConversationMessagePointerSchema,
  readConversationMessageStoreJson,
  sha256Hex,
  type ConversationMessageHead,
  type ConversationMessageJournal,
  type ConversationMessagePointer,
} from "./workspaceConversationMessageJournal.ts"

// Hash-keyed lookup records. Each one holds only pointers into committed
// pages: the transaction that wrote it (`written`), its value (`current`) and
// the value it replaced (`previous`). A record whose writer never published
// HEAD falls back to `previous`, so a crash cannot turn a tentative pointer
// into a committed message, and a reused revision number is told apart by
// batch identity.

export type ConversationMessageIndexDomain = "id" | "run" | "body"

const IndexRecordSchema = z.object({
  format: z.literal("codevalanche.conversation-messages.index"),
  v: z.literal(2),
  workspaceId: z.string().min(1),
  conversationId: z.string().min(1),
  domain: z.enum(["id", "run", "body"]),
  key: z.string().min(1),
  written: z.object({ revision: z.number().int().positive(), batchId: z.string().uuid() }).strict(),
  current: ConversationMessagePointerSchema.nullable(),
  previous: ConversationMessagePointerSchema.nullable(),
}).strict()

export function conversationMessageRunKey(runId: string, role: "user" | "assistant") {
  return JSON.stringify([runId, role])
}

/** Adoption identity of an unbound composer prompt: same trimmed body, no run. */
export function conversationMessagePendingKey(message: { role: string; runId?: string | null; body: string }) {
  if (message.role !== "user" || message.runId?.trim()) return null
  return sha256Hex(message.body.trim())
}

export function createConversationMessageIndex(input: {
  workspaceId: string
  conversationId: string
  head: ConversationMessageHead
  journal: ConversationMessageJournal
}) {
  const resolved = new Map<string, ConversationMessagePointer | null>()
  const staged = new Map<string, { domain: ConversationMessageIndexDomain; key: string; current: ConversationMessagePointer | null }>()
  const address = (domain: ConversationMessageIndexDomain, key: string) => `${domain}\u0000${key}`
  const filePath = (domain: ConversationMessageIndexDomain, key: string) =>
    input.journal.resolve(`index/${domain[0]}-${sha256Hex(address(domain, key)).slice(0, 40)}.json`)

  /** The last committed pointer for this key under the transaction's HEAD. */
  async function committed(domain: ConversationMessageIndexDomain, key: string) {
    const id = address(domain, key)
    if (resolved.has(id)) return resolved.get(id) ?? null
    const raw = await readConversationMessageStoreJson(filePath(domain, key))
    let value: ConversationMessagePointer | null = null
    if (raw !== null) {
      const record = IndexRecordSchema.parse(raw)
      if (record.workspaceId !== input.workspaceId || record.conversationId !== input.conversationId
        || record.domain !== domain || record.key !== key) {
        throw new Error("conversation_message_store_index_binding_mismatch")
      }
      if (await input.journal.isCommitted(input.head, record.written)) {
        value = record.current
      } else {
        value = record.previous
        if (value && !await input.journal.isCommitted(input.head, value)) {
          throw new Error("conversation_message_store_index_previous_uncommitted")
        }
      }
    }
    resolved.set(id, value)
    return value
  }

  async function stage(domain: ConversationMessageIndexDomain, key: string, current: ConversationMessagePointer | null) {
    await committed(domain, key)
    staged.set(address(domain, key), { domain, key, current })
  }

  function writes(written: { revision: number; batchId: string }) {
    return [...staged.entries()].map(([id, record]) => ({
      path: filePath(record.domain, record.key),
      value: {
        format: "codevalanche.conversation-messages.index", v: 2,
        workspaceId: input.workspaceId, conversationId: input.conversationId,
        domain: record.domain, key: record.key, written,
        current: record.current,
        previous: resolved.get(id) ?? null,
      },
    }))
  }

  return { committed, stage, writes }
}
