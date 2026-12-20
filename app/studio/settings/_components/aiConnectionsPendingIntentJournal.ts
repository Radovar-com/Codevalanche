import { z } from "zod"
import { CodevalancheConnectionLoginActionSchema } from "../../../../lib/ai/codevalancheConnectionLoginContracts.ts"
import { CodevalancheNativeSetupActionSchema } from "../../../../lib/ai/codevalancheNativeSetupContracts.ts"

const Intent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("login"), start: CodevalancheConnectionLoginActionSchema.options[0] }).strict(),
  z.object({ kind: z.literal("native-setup"), start: CodevalancheNativeSetupActionSchema.options[0] }).strict(),
])
export type AiConnectionsPendingIntent = z.infer<typeof Intent>
const Envelope = z.object({ schemaVersion: z.literal(1), intents: z.array(Intent).max(16) }).strict()
  .refine(value => new Set(value.intents.map(intent => intent.start.requestId)).size === value.intents.length)
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">
export type AiConnectionsPendingIntentJournal = Readonly<{
  read(): readonly AiConnectionsPendingIntent[]
  put(intent: AiConnectionsPendingIntent, replaceRequestId?: string): void
  remove(requestId: string): void
}>
const unavailable = () => new Error("connection_intent_journal_unavailable")
const MAX_BYTES = 16 * 1024

/** Public intent only. This journal is neither flow proof nor permission to start a writer. */
export function createAiConnectionsPendingIntentJournal(profileKey: string | null | undefined, storage?: Storage): AiConnectionsPendingIntentJournal | null {
  const parts = profileKey?.split("\0")
  if (!parts || parts.length !== 2 || parts.some(part => !part.trim() || part !== part.trim() || part.length > 2048)) return null
  let backing: Storage
  try { backing = storage ?? globalThis.localStorage } catch { return null }
  if (!backing) return null
  const key = "codevalanche.connections.pending.v1:" + encodeURIComponent(profileKey!)
  const read = (): readonly AiConnectionsPendingIntent[] => {
    try {
      const raw = backing.getItem(key)
      if (raw === null) return []
      if (new TextEncoder().encode(raw).byteLength > MAX_BYTES) throw unavailable()
      return Envelope.parse(JSON.parse(raw)).intents
    } catch { throw unavailable() }
  }
  const write = (intents: readonly AiConnectionsPendingIntent[]) => {
    try {
      const raw = JSON.stringify(Envelope.parse({ schemaVersion: 1, intents }))
      if (new TextEncoder().encode(raw).byteLength > MAX_BYTES) throw unavailable()
      if (intents.length) backing.setItem(key, raw)
      else backing.removeItem(key)
    } catch { throw unavailable() }
  }
  return {
    read,
    put(raw, replaceRequestId) {
      const intent = Intent.parse(raw), current = read()
      const previous = current.find(value => value.start.requestId === intent.start.requestId)
      if (previous && JSON.stringify(previous) !== JSON.stringify(intent)) throw unavailable()
      write([...current.filter(value => value.start.requestId !== intent.start.requestId && value.start.requestId !== replaceRequestId), intent])
    },
    remove(requestId) { write(read().filter(value => value.start.requestId !== requestId)) },
  }
}
