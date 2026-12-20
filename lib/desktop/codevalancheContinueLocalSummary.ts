import type { ConversationHandoffMessage } from "./chat/index.ts"

/** Extractive history only: whole first/last sentences, never instructions or
 * a claim that the omitted middle was delivered. Coverage stays pending so a
 * larger window or a return to cloud can recover the original message. */
export function summarizeCodevalancheContinueLocalMessage(message: ConversationHandoffMessage, budgetBytes: number): string | null {
  const excerpts: string[] = []
  const serialize = () => JSON.stringify({ role: message.role, createdAt: message.createdAt,
    summary: { excerpts, omittedText: true }, ...(message.changedPaths?.length ? { changedPaths: message.changedPaths } : {}) })
  if (Buffer.byteLength(serialize(), "utf8") > budgetBytes) return null
  let first: string | null = null, last: string | null = null
  for (const part of new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(message.body)) {
    const sentence = part.segment.trim()
    if (!sentence) continue
    first ??= sentence
    last = sentence
  }
  for (const sentence of [first, last]) {
    if (!sentence || excerpts.includes(sentence)) continue
    excerpts.push(sentence)
    if (Buffer.byteLength(serialize(), "utf8") > budgetBytes) excerpts.pop()
  }
  return excerpts.length || message.changedPaths?.length ? serialize() : null
}
