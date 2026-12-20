import { formatCodevalancheDuration as formatSharedDuration } from "../../../lib/localization/codevalancheDisplayFormat.ts"
/**
 * The one presentation model for subagent activity, shared by the transcript
 * row and the side panel.
 *
 * Both surfaces show the same agents at the same moment, and when they derived
 * their own grouping they disagreed the instant a child finished mid-render:
 * the row said "3 working" while the panel already listed it under Done. The
 * grouping, the ordering, the sentence and the elapsed reading are decided
 * ONCE, here, and the two surfaces only draw.
 *
 * Pure: no React, no clock of its own. `nowMs` is passed in so a caller that
 * re-renders on a ticking clock and a test that pins one both get the same
 * answer.
 */
import type { CodevalancheAgentChildActivity } from "@/lib/agent/codevalancheAgentChildActivityEnvelope"
import type { CodevalancheAgentSubagentSummary } from "@/lib/agent/codevalancheAgentSubagentTranscripts"

export type CodevalancheSubagentView = {
  childId: string
  parentChildId: string | null
  label: string
  role: string | null
  status: CodevalancheAgentChildActivity["status"]
  /** The child's latest step, or null when it has not reported one. */
  detail: string | null
  resultPreview: string | null
  startedAt: string | null
  updatedAt: string | null
  /**
   * Elapsed while working (to the caller's clock); once it ended, from its
   * start to its last report -- fixed. Null when the child carries no
   * timestamps at all — envelopes written before the contract had them.
   * Null means "say nothing", never "zero".
   */
  elapsedMs: number | null
  /** Which harness ran it (the envelope's own `source`): whether a Stop can exist for it. */
  source: CodevalancheAgentChildActivity["source"]
}

export type CodevalancheSubagentGroups = {
  active: CodevalancheSubagentView[]
  done: CodevalancheSubagentView[]
  /** Every agent, active first, in the order the two lists are drawn. */
  ordered: CodevalancheSubagentView[]
  activeCount: number
  doneCount: number
  failedCount: number
  /** Ended by the harness before they returned (defect 10). Counted in `doneCount` too. */
  stoppedCount: number
}

export function buildCodevalancheSubagentGroups(
  activities: readonly CodevalancheAgentChildActivity[],
  nowMs: number,
  summaries?: ReadonlyMap<string, CodevalancheAgentSubagentSummary>,
): CodevalancheSubagentGroups {
  // The stream re-emits an envelope per child on every change, so the same
  // childId arrives many times. The LAST envelope for a child is its state;
  // grouping the raw stream would list one agent once per step it reported.
  const latestByChild = new Map<string, CodevalancheAgentChildActivity>()
  for (const activity of activities) latestByChild.set(activity.childId, activity)

  const views = [...latestByChild.values()].map((activity): CodevalancheSubagentView => {
    const summary = summaries?.get(activity.childId)
    const ended = summary && summary.status !== "working" ? summary : null
    const status = ended?.status ?? activity.status
    const startedAt = ended?.startedAt ?? activity.startedAt ?? null
    const updatedAt = ended?.endedAt ?? activity.updatedAt ?? null
    const startedMs = startedAt ? Date.parse(startedAt) : Number.NaN
    const reference = status === "working" ? nowMs : updatedAt ? Date.parse(updatedAt) : Number.NaN
    const elapsedMs = ended?.durationMs ?? (Number.isFinite(startedMs) && Number.isFinite(reference)
      ? Math.max(0, reference - startedMs)
      : null)
    return {
      childId: activity.childId,
      parentChildId: activity.parentChildId,
      label: activity.label,
      role: activity.role,
      status,
      detail: activity.detail?.trim() || null,
      resultPreview: activity.resultPreview?.trim() || null,
      startedAt,
      updatedAt,
      elapsedMs,
      source: activity.source,
    }
  })

  // Longest-running first inside each group. A list that reordered itself every
  // time a child reported a step would be unreadable while three of them work.
  const byElapsedDesc = (left: CodevalancheSubagentView, right: CodevalancheSubagentView) =>
    (right.elapsedMs ?? 0) - (left.elapsedMs ?? 0)

  const active = views.filter((view) => view.status === "working").sort(byElapsedDesc)
  const done = views.filter((view) => view.status !== "working").sort(byElapsedDesc)

  return {
    active,
    done,
    ordered: [...active, ...done],
    activeCount: active.length,
    doneCount: done.length,
    failedCount: views.filter((view) => view.status === "failed").length,
    stoppedCount: views.filter((view) => view.status === "stopped").length,
  }
}

export type CodevalancheSubagentSectionRow = {
  view: CodevalancheSubagentView
  /** 0 for an agent whose parent is not in this section; one level per parent above it. */
  depth: number
}

/**
 * One Subagents-panel section, every child directly under the agent that
 * spawned it (defect 10, owner's capture, 9 Oct 2026).
 *
 * The section used to be sorted by elapsed time alone and indented separately
 * on `parentChildId`, so an indented child sat under whichever row happened to
 * be above it: "Attachment chip bugs 4 and 6" showed under "Investigate bugs 3
 * and 2" while its real parent was "Investigate bugs 1, 4 and 6". The order
 * inside one level is still the section's (longest-running first); a child
 * whose parent is in the other section, or not on screen at all, is a root here
 * and is never hidden. A parent chain that loops is broken at the repeat.
 */
export function layoutCodevalancheSubagentSection(
  views: readonly CodevalancheSubagentView[],
): CodevalancheSubagentSectionRow[] {
  const inSection = new Map(views.map((view) => [view.childId, view]))
  const childrenOf = new Map<string, CodevalancheSubagentView[]>()
  const roots: CodevalancheSubagentView[] = []
  for (const view of views) {
    const parentId = view.parentChildId
    if (!parentId || parentId === view.childId || !inSection.has(parentId) || loopsBack(view, inSection)) {
      roots.push(view)
      continue
    }
    const siblings = childrenOf.get(parentId)
    if (siblings) siblings.push(view)
    else childrenOf.set(parentId, [view])
  }
  const rows: CodevalancheSubagentSectionRow[] = []
  const placed = new Set<string>()
  const walk = (view: CodevalancheSubagentView, depth: number) => {
    if (placed.has(view.childId)) return
    placed.add(view.childId)
    rows.push({ view, depth })
    for (const child of childrenOf.get(view.childId) ?? []) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  // Belt and braces: nothing in the section may go missing from the rows.
  for (const view of views) walk(view, 0)
  return rows
}

function loopsBack(
  view: CodevalancheSubagentView,
  inSection: ReadonlyMap<string, CodevalancheSubagentView>,
): boolean {
  const seen = new Set<string>([view.childId])
  let cursor = view.parentChildId
  while (cursor && inSection.has(cursor)) {
    if (seen.has(cursor)) return true
    seen.add(cursor)
    cursor = inSection.get(cursor)?.parentChildId ?? null
  }
  return false
}

export type CodevalancheSubagentTreeNode = {
  view: CodevalancheSubagentView
  children: CodevalancheSubagentTreeNode[]
}

export type CodevalancheSubagentTreeRow = {
  view: CodevalancheSubagentView
  /** 0 for a root; one level per parent above it. */
  depth: number
  hasChildren: boolean
  expanded: boolean
  /** Working agents anywhere under this one. */
  activeDescendantCount: number
}

/**
 * The nesting the envelope has always recorded, finally drawn as nesting.
 *
 * `parentChildId` was written by both harnesses and read by exactly one
 * surface, which turned it into a single 20px indent — so an agent three
 * levels deep looked exactly like one nested once, and an agent whose parent
 * was not on screen looked like a root. A tree says which agent asked for
 * which.
 *
 * Two rules keep it from ever losing an agent:
 *   - an agent whose parent is not in this set is a ROOT, not a hidden child.
 *     Children can arrive before parents on a live stream, and a reader who
 *     cannot see the parent must still see the child.
 *   - a parent chain that loops back on itself is broken at the repeat. A
 *     malformed envelope pair must not hang the transcript.
 */
export function buildCodevalancheSubagentTree(
  groups: CodevalancheSubagentGroups,
): CodevalancheSubagentTreeNode[] {
  const nodes = new Map<string, CodevalancheSubagentTreeNode>()
  for (const view of groups.ordered) nodes.set(view.childId, { view, children: [] })

  const roots: CodevalancheSubagentTreeNode[] = []
  for (const view of groups.ordered) {
    const node = nodes.get(view.childId)!
    const parent = view.parentChildId ? nodes.get(view.parentChildId) : undefined
    if (!parent || parent === node || createsCycle(view.childId, view.parentChildId, nodes)) {
      roots.push(node)
      continue
    }
    parent.children.push(node)
  }
  return roots
}

function createsCycle(
  childId: string,
  parentChildId: string | null,
  nodes: ReadonlyMap<string, CodevalancheSubagentTreeNode>,
): boolean {
  const seen = new Set<string>([childId])
  let cursor = parentChildId
  while (cursor) {
    if (seen.has(cursor)) return true
    seen.add(cursor)
    cursor = nodes.get(cursor)?.view.parentChildId ?? null
  }
  return false
}

/**
 * The tree as the rows a list actually draws, honouring what is expanded.
 *
 * A collapsed parent keeps its subtree out of the rows but still reports how
 * many agents are working inside it, so collapsing never hides the fact that
 * work is going on down there.
 */
export function flattenCodevalancheSubagentTree(
  roots: readonly CodevalancheSubagentTreeNode[],
  expandedChildIds: ReadonlySet<string>,
): CodevalancheSubagentTreeRow[] {
  const rows: CodevalancheSubagentTreeRow[] = []
  const walk = (node: CodevalancheSubagentTreeNode, depth: number) => {
    const expanded = node.children.length > 0 && expandedChildIds.has(node.view.childId)
    rows.push({
      view: node.view,
      depth,
      hasChildren: node.children.length > 0,
      expanded,
      activeDescendantCount: countActiveDescendants(node),
    })
    if (expanded) for (const child of node.children) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  return rows
}

function countActiveDescendants(node: CodevalancheSubagentTreeNode): number {
  let total = 0
  for (const child of node.children) {
    if (child.view.status === "working") total += 1
    total += countActiveDescendants(child)
  }
  return total
}

/** Every agent that has at least one child — what "expand all" opens. */
export function collectCodevalancheSubagentParentIds(
  roots: readonly CodevalancheSubagentTreeNode[],
): string[] {
  const ids: string[] = []
  const walk = (node: CodevalancheSubagentTreeNode) => {
    if (node.children.length > 0) ids.push(node.view.childId)
    for (const child of node.children) walk(child)
  }
  for (const root of roots) walk(root)
  return ids
}

/**
 * "Substrate research, Premise analysis and Roadmap options started working".
 *
 * Names, not a count: the reader recognises what they asked for far faster than
 * they parse "3 subagents". The count comes back only past the point where the
 * names stop fitting on one line.
 */
export function formatCodevalancheSubagentSentence(groups: CodevalancheSubagentGroups): string {
  const names = groups.active.map((view) => view.label)
  if (names.length === 0) {
    if (groups.doneCount === 0) return "No subagents"
    return groups.failedCount > 0
      ? `${groups.doneCount} finished, ${groups.failedCount} failed`
      : `${groups.doneCount} finished`
  }
  if (names.length > 3) return `${names.length} subagents working`
  return `${formatNameList(names)} started working`
}

function formatNameList(names: readonly string[]): string {
  if (names.length === 1) return names[0]!
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
}

/**
 * "37s", "4m 9s", "2h 5m" — the same reading the run timer uses.
 *
 * Returns null rather than "0s" for an unknown duration, so a surface cannot
 * accidentally claim an agent finished instantly.
 */
export function formatCodevalancheSubagentDuration(elapsedMs: number | null): string | null {
  if (elapsedMs === null || !Number.isFinite(elapsedMs)) return null
  return formatSharedDuration(elapsedMs)
}

/**
 * "12.3K" -- an agent's size in the reader's number format, compact; "≈12.3K"
 * while it is the size of the agent's latest request rather than the harness's
 * own total (owner, 11 Oct 2026). Null for an unknown count: say nothing.
 */
export function formatCodevalancheSubagentTokens(
  tokens: number | null,
  estimated: boolean,
  locale: string,
): string | null {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return null
  let text: string
  try {
    text = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(tokens)
  } catch {
    text = String(tokens)
  }
  return estimated ? `≈${text}` : text
}
