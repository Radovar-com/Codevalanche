/**
 * The coordinator's corrections of its own earlier words (SPEC-SINCRONIZARE
 * "Corrected message", engine `missions_correct`). The stored message never
 * changes: when it is drawn, the words that are no longer true are struck
 * through and the correction follows them, in the coordinator's own
 * messages written before the correction — in the one message it names
 * (`messageAt`) and only there, at the first place the words appear.
 */
export type CodevalancheCoordinatorCorrection = { wrong: string; correction: string; atMs: number
  /**
   * Execuție 36 (COR-K): the creation time of the ONE message this correction is about. `null`: that message is
   * not known (it left the conversation): nothing is struck. Absent: an engine older than this field.
   */
  messageAt?: string | null }

/** Whether a correction is about this message (only the named one, never another with the same phrase). */
function aboutThisMessage(item: CodevalancheCoordinatorCorrection, createdAtMs: number): boolean {
  if (!("messageAt" in item) || item.messageAt === undefined) return true
  if (!item.messageAt) return false
  return Date.parse(item.messageAt) === createdAtMs
}

/** Markdown has its own meaning for these; the quoted words are shown as written. */
function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_~[\]<>|])/gu, "\\$1")
}

/**
 * The body with each applicable correction drawn in, or null when none
 * applies. `label` writes "[Corrected: …]" in the reader's language.
 */
export function applyCodevalancheCoordinatorCorrections(input: {
  body: string
  createdAtMs: number | null
  corrections: readonly CodevalancheCoordinatorCorrection[] | undefined
  label: (correction: string) => string
}): string | null {
  if (!input.corrections?.length || input.createdAtMs === null) return null
  let body = input.body, changed = false
  for (const item of input.corrections) {
    if (!item.wrong || item.atMs <= input.createdAtMs || !aboutThisMessage(item, input.createdAtMs)) continue
    const at = body.indexOf(item.wrong)
    if (at < 0) continue
    const drawn = `~~${escapeMarkdown(item.wrong)}~~ *${escapeMarkdown(input.label(item.correction))}*`
    body = body.slice(0, at) + drawn + body.slice(at + item.wrong.length)
    changed = true
  }
  return changed ? body : null
}
