import { formatCodevalancheAgentUserFacingError } from "../../../lib/agent/codevalancheAgentErrorPresentation.ts"

/**
 * Re-renders run-status lines that were WRITTEN into a transcript before the
 * copy behind them was fixed.
 *
 * The defect (D24, measured on 0.2.6464, 2026-09-04): a stored assistant
 * message still reads "Run-ul a esuat: claude_cli_external_agent_failed" — the
 * Romanian status copy retired by `ed49698b2` plus the bare Claude CLI failure
 * code that commit also gave a sentence to. The run happened; the sentence it
 * produced was persisted; both fixes only changed what NEW runs write.
 *
 * The rule this module keeps: PRESENTATION ONLY. Nothing here writes to a
 * store. The durable transcript keeps the exact bytes the run recorded — that
 * is what a receipt is for — and the reader gets today's sentence. A migration
 * that rewrote conversation files to fix a wording would be editing evidence.
 *
 * Conservatively matched on purpose. Only the exact strings the retired code
 * emitted are recognised, and a failure code is only re-worded when the tail of
 * the line is a bare snake_case identifier — never when it is already a
 * sentence, which would put the error formatter's heuristics to work on prose
 * the user already read.
 *
 * TWO SCOPES, because the app ships a Romanian bundle and an assistant writing
 * in Romanian produces sentences byte-identical to the retired copy.
 *
 * - The failure-prefix form ("Run-ul a esuat: claude_cli_external_agent_failed")
 *   carries its provenance IN ITS SHAPE: the tail is a bare snake_case failure
 *   code, a machine identifier no model writes as prose. That form is
 *   re-rendered for every caller.
 * - The retired SENTENCES ("Run-ul a esuat.") are indistinguishable from a
 *   model's own Romanian line, so they are re-rendered only when the caller
 *   passes `runtimeWritten` — i.e. it can prove the runtime transcript writer
 *   produced this body, because the delivery entry is a PERSISTED TRANSCRIPT
 *   ROW carrying the runId that wrote it — and then only inside the FINAL
 *   section, which is the slot `_runtimeTranscript.ts` appends its status to.
 *   `isCodevalancheStudioRuntimeWrittenTranscriptEntry` below is the only
 *   sanctioned way to decide that, because "an agent row with a relatedId" is
 *   four families wide and three of them are live producers of Romanian copy.
 *
 * `tests/codevalanche-workspace-chat-markdown.test.mts` is the contract that
 * forbids the wider rule: the settled renderer must not rewrite prose by
 * vocabulary. Pass 1 of this lane broke it by calling the sentence table from
 * `formatAssistantMessageMarkdown` unconditionally.
 */

/**
 * The ONE conversation-entry family whose `relatedId` is the id of the run
 * that wrote the body: the persisted transcript row built at
 * `lib/codevalanche/workspace/workspaceConversation.ts:170-204`, which is the
 * only producer of an `id` starting with `message:` and the only one that
 * sets `relatedId: message.runId`.
 *
 * `kind === "agent" && relatedId` alone is NOT that family. The same file gives
 * both to three more families, and none of them carries a runId:
 *
 * - `activity:<id>`   -> `relatedId: entry.turnId`  (an activity summary)
 * - `assistant:<id>`  -> `relatedId: turn.id`, body built TODAY by
 *   `normalizeCodevalancheWorkspaceAssistantConversationBody`, which still
 *   emits "Modificarile au fost respinse.", "Run-ul nu a reusit." and
 *   "Modificarile sunt pregatite pentru verificare." and joins the body with
 *   SINGLE newlines. Re-rendering that family printed two Romanian lines
 *   followed by one English one (measured 2026-09-05; see the suite).
 * - `agent-loop:<id>` -> `relatedId: run.id` for a run row, not a message.
 */
const PERSISTED_TRANSCRIPT_ENTRY_ID_PREFIX = "message:"

export type CodevalancheStudioTranscriptProvenanceEntry = {
  id?: string | null
  kind?: string | null
  relatedId?: string | null
}

/**
 * True only for a persisted transcript row written by a run. This is the whole
 * provenance rule; nothing else may set `runtimeWritten`.
 */
export function isCodevalancheStudioRuntimeWrittenTranscriptEntry(
  entry: CodevalancheStudioTranscriptProvenanceEntry | null | undefined,
): boolean {
  if (!entry || entry.kind !== "agent") return false
  if (typeof entry.id !== "string") return false
  if (!entry.id.startsWith(PERSISTED_TRANSCRIPT_ENTRY_ID_PREFIX)) return false
  return typeof entry.relatedId === "string" && entry.relatedId.length > 0
}

export type CodevalancheStudioLegacyRunStatusScope = {
  /**
   * True only when the CALLER can prove the runtime transcript writer produced
   * this text. Never infer it from the words themselves — that inference is the
   * mistake this option exists to make impossible.
   */
  runtimeWritten?: boolean
}

/**
 * Every status string `_runtimeTranscript.ts` emitted before `ed49698b2`,
 * mapped onto the sentence the same branch produces today. Written as pairs of
 * the exact retired text so a reader can diff this table against that commit.
 */
const LEGACY_RUN_STATUS_SENTENCES: ReadonlyArray<readonly [string, string]> = [
  ["Run-ul s-a finalizat.", "The run finished."],
  ["Run-ul a esuat.", "The run failed."],
  ["Run-ul nu a reusit.", "The run did not succeed."],
  ["Run-ul a fost oprit.", "The run was stopped."],
  [
    "Run-ul a fost oprit fara aplicarea modificarilor.",
    "The run was stopped without applying the changes.",
  ],
  [
    "Run-ul a fost intrerupt inainte sa produca un raspuns.",
    "The run was interrupted before it produced an answer.",
  ],
  [
    "Oprirea a fost ceruta inainte ca run-ul sa produca un raspuns.",
    "Stop was requested before the run produced an answer.",
  ],
  [
    "Run-ul s-a incheiat fara sa produca un raspuns. Incearca din nou.",
    "The run ended without producing an answer. Try again.",
  ],
  [
    "Modificarile sunt pregatite pentru review. Verifica diff-ul, apoi alege Apply sau Reject.",
    "The changes are ready for review. Check the diff, then choose Apply or Reject.",
  ],
  ["Modificarile sunt pregatite pentru verificare.", "The changes are ready for review."],
  ["Modificarile au fost aplicate in proiect.", "The changes were applied to the project."],
  ["Modificarile au fost respinse.", "The changes were rejected."],
]

const LEGACY_RUN_STATUS_SENTENCE_MAP = new Map(LEGACY_RUN_STATUS_SENTENCES)

/** The retired and the current spelling of the "a run failed with X" prefix. */
const RUN_FAILED_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["Run-ul a esuat: ", "The run failed: "],
  ["The run failed: ", "The run failed: "],
]

/**
 * A bare failure code, as `failedReason` carries it: lowercase snake_case, no
 * spaces. Anything else in that position is a sentence somebody already wrote
 * and it is left exactly as it is.
 */
const BARE_FAILURE_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/

/**
 * Re-render one stored line. Returns the line unchanged when it is not a status
 * line this module recognises.
 */
export function retranslateCodevalancheStudioLegacyRunStatusLine(
  line: string,
  scope: CodevalancheStudioLegacyRunStatusScope = {},
): string {
  const trimmedEnd = line.replace(/\s+$/, "")
  const indent = /^\s*/.exec(trimmedEnd)?.[0] ?? ""
  const text = trimmedEnd.slice(indent.length)
  if (!text) return line

  if (scope.runtimeWritten === true) {
    const sentence = LEGACY_RUN_STATUS_SENTENCE_MAP.get(text)
    if (sentence) return `${indent}${sentence}`
  }

  for (const [legacyPrefix, currentPrefix] of RUN_FAILED_PREFIXES) {
    if (!text.startsWith(legacyPrefix)) continue
    const tail = text.slice(legacyPrefix.length).trim()
    if (!BARE_FAILURE_CODE.test(tail)) {
      if (scope.runtimeWritten !== true) return line
      // Already a sentence. Only the prefix, if it is the retired one, is
      // brought up to date; the explanation is left exactly as recorded.
      return legacyPrefix === currentPrefix ? line : `${indent}${currentPrefix}${tail}`
    }
    const known = formatCodevalancheAgentUserFacingError(tail)
    // `formatCodevalancheAgentUserFacingError` echoes anything it has no copy
    // for, so an unchanged answer means "still no sentence for this code" — and
    // then the code stays visible rather than being replaced by a guess.
    return known === tail ? `${indent}${currentPrefix}${tail}` : `${indent}${currentPrefix}${known}`
  }
  return line
}

/**
 * The first line of the last blank-line-separated block — the slot the runtime
 * transcript writer appends its status to. `_runtimeTranscript.ts` joins the
 * model's answer, the changed-files list and the status with blank lines, status
 * last, so nothing above that boundary is the runtime's sentence. A body with a
 * single section is entirely the runtime's when the caller says so.
 */
function resolveFinalSectionStart(lines: readonly string[]): number {
  for (let index = lines.length - 1; index > 0; index -= 1) {
    if (lines[index]?.trim() !== "") continue
    if (lines.slice(index + 1).some((line) => line.trim() !== "")) return index + 1
  }
  return 0
}

/**
 * Re-render every recognised status line in a stored message body, leaving
 * fenced code blocks untouched — a transcript that quotes the old sentence
 * inside a code fence is quoting it on purpose.
 *
 * The retired SENTENCES are re-rendered only when `scope.runtimeWritten` is true
 * AND the line sits in the final section. The failure-prefix + bare-code form is
 * re-rendered everywhere, because its tail is a machine identifier.
 */
export function retranslateCodevalancheStudioLegacyRunStatusCopy(
  body: string,
  scope: CodevalancheStudioLegacyRunStatusScope = {},
): string {
  if (typeof body !== "string" || body.length === 0) return body
  const lines = body.split(/\r?\n/)
  const finalSectionStart = scope.runtimeWritten === true
    ? resolveFinalSectionStart(lines)
    : lines.length
  let inFence = false
  let changed = false
  const out = lines.map((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      return line
    }
    if (inFence) return line
    const next = retranslateCodevalancheStudioLegacyRunStatusLine(line, {
      runtimeWritten: index >= finalSectionStart,
    })
    if (next !== line) changed = true
    return next
  })
  return changed ? out.join("\n") : body
}
