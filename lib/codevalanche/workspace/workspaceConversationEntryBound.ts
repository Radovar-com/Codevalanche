import { conversationReportEntryLimit } from "../../generated/contracts/workspace-routes/conversation-report.ts"

/**
 * How much of an assembled transcript one conversation report carries.
 *
 * THE DEFECT THIS EXISTS TO NAME. `buildWorkspaceConversationReport` ended with
 * `entries: entries.slice(-80)`. That one expression meant no transcript in the
 * product could ever be longer than eighty entries, and — worse — nothing in the
 * payload said so. A thread with two thousand entries and a thread with eighty
 * were byte-indistinguishable to every consumer: the studio document, the
 * conversation resource that pages "the whole thread", and the workspace EXPORT,
 * which therefore shipped a truncated conversation as the complete record.
 *
 * Measured on the reference profile copy (Lot 3b): three conversations seeded at
 * 80, 500 and 2 000 entries all answered `page.total = 80`, and
 * `page.olderRemaining = 0`. The pager Lot 3 landed was paging inside the last
 * eighty entries of history and reporting that nothing older remained.
 *
 * So the bound stays — an unbounded document render is not an improvement — but
 * it becomes EXPLICIT and REPORTED:
 *
 * - the default is unchanged, so the studio document still renders at most
 *   eighty entries and no navigation gets slower;
 * - the report says how long the thread really is (`entryTotal`) and whether
 *   what it carries is all of it (`truncated`), so a short payload can never
 *   again be mistaken for a short conversation;
 * - `entryLimit: null` asks for the whole history, which is what a pager and an
 *   export need and what neither could previously get.
 */

/**
 * The bound the transcript has always shipped, now named.
 *
 * Kept at eighty on purpose: changing it would change the cost of every studio
 * document render, which is a different measurement from the one Lot 3b makes.
 */
export const CODEVALANCHE_WORKSPACE_CONVERSATION_REPORT_ENTRY_LIMIT = conversationReportEntryLimit

export type CodevalancheWorkspaceConversationReportEntryBound<Entry> = Pick<
  ReturnType<typeof resolveWorkspaceConversationReportEntryWindow>,
  "entryLimit" | "truncated"
> & {
  /** The newest `entryLimit` entries, or all of them when the limit is null. */
  entries: Entry[]
  /** How long the assembled thread actually is, before any bound. */
  entryTotal: number
}

export function boundWorkspaceConversationReportEntries<Entry>(
  entries: readonly Entry[],
  options: { entryLimit?: number | null } = {},
): CodevalancheWorkspaceConversationReportEntryBound<Entry> {
  const window = resolveWorkspaceConversationReportEntryWindow(entries.length, options)
  return {
    entries: entries.slice(window.start, window.end),
    entryTotal: entries.length,
    entryLimit: window.entryLimit,
    truncated: window.truncated,
  }
}

/**
 * WHICH entries a report carries, as an interval — before any of them exist.
 *
 * This is the same arithmetic `boundWorkspaceConversationReportEntries` has
 * always done, lifted off the array so the report can decide what to carry
 * BEFORE it hydrates anything. That is lane P1's whole mechanism: a page
 * request used to assemble the complete transcript — every entry, every
 * snapshot diff on disk — and then slice out the interval it answered.
 *
 * One authority for two callers: the bound above, and the page window below.
 */
export function resolveWorkspaceConversationReportEntryWindow(
  entryTotal: number,
  options: {
    entryLimit?: number | null
    /** One page counted from the newest end; wins over `entryLimit`. */
    entryPage?: { limit?: number | null; before?: number | null; defaultLimit?: number }
  } = {},
) {
  const total = Math.max(0, Math.floor(entryTotal))
  if (options.entryPage) {
    const page = resolveWorkspaceConversationEntryPageWindow(total, options.entryPage)
    // A page's report envelope keeps saying `entryLimit: null` and
    // `truncated: false`, because that is what the pager's caller has always
    // been handed: the page's own extent travels in the `page` field, and
    // `entryTotal` is the thread's real length either way.
    return { start: page.start, end: page.end, entryLimit: null, truncated: false }
  }
  if (options.entryLimit === null) {
    return { start: 0, end: total, entryLimit: null, truncated: false }
  }
  const entryLimit = readUsableEntryCount(options.entryLimit)
    ?? CODEVALANCHE_WORKSPACE_CONVERSATION_REPORT_ENTRY_LIMIT
  return {
    start: Math.max(0, total - entryLimit),
    end: total,
    entryLimit,
    truncated: total > entryLimit,
  }
}

/**
 * One page of a transcript as an INTERVAL, counted from the newest end.
 *
 * `sliceStudioConversationEntryPage` (the client-side contract) and the report's
 * hydration window both count pages this way, and they must agree exactly or a
 * page would carry entries the client did not ask for. So they share this.
 */
export function resolveWorkspaceConversationEntryPageWindow(
  entryTotal: number,
  options: { limit?: number | null; before?: number | null; defaultLimit?: number } = {},
): { start: number; end: number; limit: number; olderRemaining: number } {
  const total = Math.max(0, Math.floor(entryTotal))
  const limit = Math.max(
    1,
    readUsableEntryCount(options.limit)
      ?? readUsableEntryCount(options.defaultLimit)
      ?? CODEVALANCHE_WORKSPACE_CONVERSATION_REPORT_ENTRY_LIMIT,
  )
  const before = Math.max(0, Math.min(total, readUsableEntryCount(options.before) ?? 0))
  const end = total - before
  const start = Math.max(0, end - limit)
  return { start, end, limit, olderRemaining: start }
}

function readUsableEntryCount(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return null
  return Math.floor(value)
}
