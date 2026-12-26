/**
 * n10 U1a.2 (h): the card of an action nobody knows the outcome of, from S3's read-only route
 * `GET …/projects/approvals` (`openActions`), and the check cards (U1b.2). Pure. n10 NATIV / B2-curat
 * 0003b: the owner's push card the git guard asked for is deleted; a push on "ask" gets the CLI's own card.
 *
 * RV1 M3: a card is built only from the recorded `action`, the thing a "Yes" is bound to. Nothing
 * else in a row reaches the screen: not `details` (the agent's words), not a `card` or `target` a
 * server might add. An action this version cannot read is not shown as something to approve.
 */

import { codevalancheStudioOwnerCardWaitsForOwner, type CodevalancheStudioWakeGaveUpOwnerCard } from "./codevalancheStudioWakeGaveUpCardModel.ts"
import type { ProjectsCheckRequest, ProjectsOwnerQuestion, ProjectsRoutineProposal, ProjectsStartPlan } from "../../../lib/projects/codevalancheProjectsView.ts"
import { studioRequest } from "../../../lib/client-runtime/studioRequest.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type OwnerOpenActionRow = { actionId?: unknown; action?: unknown; state?: unknown; from?: unknown }
export type OwnerApprovals = { openActions: readonly OwnerOpenActionRow[]
  /** Window-local only. A lost receipt needs a fresh read, a closed action must not reappear from a stale list. */
  checkingActionIds?: readonly string[]
  closedActionIds?: readonly string[]
  /** n10 A3 UI 0002: the open cards of a coordinator wake that did not get through (A3 0005's own route). */
  ownerCards?: readonly CodevalancheStudioWakeGaveUpOwnerCard[]
  /** n10 U-2 p5 (C-3 0007): the Coordinator's own decisions, for the tab of a project whose overview is not read. Absent from an older app. */
  coordinator?: { ownerQuestions: ProjectsOwnerQuestion[]; checkRequests: ProjectsCheckRequest[]; routineProposals: ProjectsRoutineProposal[]; startPlan?: ProjectsStartPlan | null } }

export type OwnerApprovalText = { key: string; values?: Record<string, string | number> }
/** What leaves: a push's address and each ref, or the exact command when nobody can tell; the folder it runs in
 * (a yes is bound to it too, RV1 A1) and the address the guard resolved (S3 0044), null when the action does not
 * say; a tool call as the action names it (S3 0044 `call`, RV1 A6, B3): server, tool and arguments, or, when the
 * harness gives only its own sentence (Codex MCP), that sentence and no arguments. Every text is already made
 * visible (`codevalancheStudioVisibleText`). */
type OwnerToolCall = { server: string | null; tool: string | null; arguments: string[] | null; question: string | null }
export type OwnerActionWhat = { pushUrl: string | null; refs: string[]; deletes: string[]; force: boolean; command: string | null
  folder: string | null; remote: string | null; call: OwnerToolCall | null
  /** S30 0010 (G9): every address of the remotes a raw remote writer names, as "remote · key: address";
   * null for an entry that cannot be read, so the card shows as many lines as the yes is bound to. */
  remoteAddresses: (string | null)[]
  /** S30 0013/0014: the pre-push hook found in the repo (whole path), which the approved push does NOT run
   * (`--no-verify`); "unreadable" when the row has one the card cannot read. Its hash binds the yes and is
   * not shown (no raw ids on screen). */
  hook: { path: string } | "unreadable" | null }
export type OwnerApprovalCardSpec = { key: string; requestId: string; title: OwnerApprovalText; what: OwnerActionWhat; lines: OwnerApprovalText[] }
export type OwnerUnknownActionCardSpec = { key: string; actionId: string; title: OwnerApprovalText; what: OwnerActionWhat; lines: OwnerApprovalText[] }

const K = "studio.coordinator.approvalCard."
const U = "studio.coordinator.unknownActionCard."
// RV1 A4: "try again" did on the server exactly what "it didn't happen" does (the row is closed as failed,
// nothing is retried), so only the two answers that mean something different are offered.
export const CODEVALANCHE_STUDIO_SETTLE_VERDICTS = [
  { verdict: "done", label: `${U}done` },
  { verdict: "not_done", label: `${U}notDone` },
] as const

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0

/**
 * RV1 A7: characters that change how a text is drawn without being seen (bidi overrides and isolates,
 * zero-width marks, other controls) are shown as their code, so nothing in a command can hide or reorder
 * another part of it. Line breaks and tabs stay.
 */
export function codevalancheStudioVisibleText(value: string): string {
  return value.replace(/[\p{Cc}\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/gu,
    c => c === "\t" || c === "\n" ? c : `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`)
}

/** One argument as a shell shows it: quoted when it is empty or holds a space, a quote or a shell character (RV1 A1). */
function shellWord(value: string): string {
  return value !== "" && /^[A-Za-z0-9_@%+=:,./~^-]+$/u.test(value) ? value : `"${value.replace(/(["\\$`])/gu, "\\$1")}"`
}

/**
 * A tool call as the action names it (`call`, S3 0044): never guessed from the command's shape (RV1 B3).
 * Claude's MCP arguments are taken as written in the recorded command when it is exactly that call
 * (RV1 B4: a number is not re-read and rounded); otherwise from `call.arguments`.
 */
function toolCall(call: unknown, command: string): OwnerToolCall | null {
  if (!record(call)) return null
  const v = codevalancheStudioVisibleText
  const server = text(call.server) ? call.server : null, tool = text(call.tool) ? call.tool : null
  if (!server && !tool) return null
  const question = text(call.question) ? v(call.question) : null
  let members: Array<[string, string]> | null = null
  if (record(call.arguments)) {
    const prefix = server && tool ? `mcp__${server}__${tool} ` : null
    members = prefix && command.startsWith(prefix) ? topLevelMembers(command.slice(prefix.length)) : null
    members ??= Object.entries(call.arguments).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])
  }
  return { server: server && v(server), tool: tool && v(tool), question, arguments: members && members.map(([key, value]) => `${v(key)}: ${v(value)}`) }
}

/**
 * The members of a JSON object as written (RV1 B4): a string value as its text, any other value
 * exactly as it stands in the recorded call, so a number past 2^53 is not shown rounded. Null when
 * the text is not one valid JSON object.
 */
function topLevelMembers(json: string): Array<[string, string]> | null {
  try { if (!record(JSON.parse(json))) return null } catch { return null }
  const members: Array<[string, string]> = []
  let depth = 0, inString = false, escaped = false, start = 1, colon = -1
  for (let index = 0; index < json.length; index++) {
    const c = json[index]!
    if (inString) { if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') inString = false; continue }
    if (c === '"') inString = true
    else if (c === "{" || c === "[") depth++
    else if (c === "}" || c === "]") {
      depth--
      if (depth === 0 && colon > 0) members.push(member(json.slice(start, colon), json.slice(colon + 1, index)))
    } else if (depth === 1 && c === ":" && colon < start) colon = index
    else if (depth === 1 && c === ",") { members.push(member(json.slice(start, colon), json.slice(colon + 1, index))); start = index + 1 }
  }
  return members
}
function member(key: string, value: string): [string, string] {
  const raw = value.trim()
  return [JSON.parse(key.trim()) as string, raw.startsWith('"') ? JSON.parse(raw) as string : raw]
}

/**
 * The action a yes is bound to (`ApprovalAction` of the git guard), in what it does; null when unreadable.
 * `unreadableCall: "asCommand"` (RV1 C1, only for an action nobody knows the outcome of): a harness
 * command whose `call` this version cannot read is shown as its raw command, never as a tool.
 */
export function codevalancheStudioOwnerActionWhat(action: unknown, options: { unreadableCall?: "refuse" | "asCommand" } = {}): OwnerActionWhat | null {
  if (!record(action)) return null
  const v = codevalancheStudioVisibleText
  const folder = text(action.repository) ? v(action.repository) : null
  if (action.kind === "git_push") {
    if (!text(action.push_url) || !Array.isArray(action.updates) || typeof action.force !== "boolean") return null
    const refs: string[] = [], deletes: string[] = []
    for (const update of action.updates) {
      if (!record(update) || !text(update.destination)) return null
      if (update.source === null || update.source === undefined) deletes.push(v(update.destination))
      else if (text(update.source)) refs.push(`${v(update.source)} → ${v(update.destination)}`)
      else return null
    }
    if (refs.length + deletes.length === 0) return null
    // S30 0013: the yes is bound to the hook too; one the card cannot read is said, never left out.
    // S30 0014: the approved push runs with --no-verify, so the card says the hook will not run.
    const binding = action.pre_push_hook
    const hook = binding === undefined || binding === null ? null
      : record(binding) && text(binding.path) && text(binding.hash) ? { path: v(binding.path) } : "unreadable" as const
    return { pushUrl: v(action.push_url), refs, deletes, force: action.force, command: null, folder, remote: null, call: null, remoteAddresses: [], hook }
  }
  if (action.kind === "git_raw") {
    if (!text(action.subcommand) || !Array.isArray(action.arguments) || !action.arguments.every(a => typeof a === "string")) return null
    // S30 0010 (RV1 C1): with several addresses `remote_url` is empty by construction; the yes is bound
    // to all of them, so each is shown. One that says the same as `remote_url` is not said twice.
    // S30-UI 0002 (RV1 N1): an entry that cannot be read keeps its place as an unreadable line; a field
    // that is there but is not a list is one such line. Missing (an older row) is none.
    const field = action.remote_addresses
    const entries: unknown[] = field === undefined || field === null ? [] : Array.isArray(field) ? field : [field]
    const addresses = entries.map(entry =>
      record(entry) && text(entry.remote) && text(entry.key) && text(entry.address) ? { remote: entry.remote, key: entry.key, address: entry.address } : null)
    const remoteUrl = text(action.remote_url) ? action.remote_url : null
    return { pushUrl: null, refs: [], deletes: [], force: false, folder, call: null,
      remote: remoteUrl && !addresses.some(entry => entry?.address === remoteUrl) ? v(remoteUrl) : null,
      remoteAddresses: addresses.map(entry => entry ? `${v(entry.remote)} · ${v(entry.key)}: ${v(entry.address)}` : null), hook: null,
      command: v(["git", action.subcommand, ...action.arguments as string[]].map(shellWord).join(" ")) }
  }
  // A harness's own command, or a tool when the action says so (`call`); the address the app computed for it.
  if (action.kind === "harness_command") {
    if (!text(action.command)) return null
    const call = toolCall(action.call, action.command)
    if (action.call !== undefined && action.call !== null && !call && options.unreadableCall !== "asCommand") return null
    const remote = record(action.target) && text(action.target.url) ? v(action.target.url) : null
    return { pushUrl: null, refs: [], deletes: [], force: false, command: v(action.command), folder, remote, call, remoteAddresses: [], hook: null }
  }
  return null
}

/**
 * n10 U1b.2 after A1 (Maintainer, 15 Nov): a check command the Coordinator wants to run while it is on "ask", one card
 * per command, built only from the command and its folder; the answer is C-D1's `check_approve` / `check_decline`.
 */
export type OwnerCheckRequestCardSpec = OwnerApprovalCardSpec
export function codevalancheStudioCheckRequestCards(requests: readonly unknown[] | null | undefined): OwnerCheckRequestCardSpec[] {
  return (requests ?? []).flatMap(row => {
    if (!record(row) || !text(row.id) || !text(row.command)) return []
    const v = codevalancheStudioVisibleText
    const what: OwnerActionWhat = { pushUrl: null, refs: [], deletes: [], force: false, command: v(row.command), folder: text(row.cwd) ? v(row.cwd) : null,
      remote: null, call: null, remoteAddresses: [], hook: null }
    // C-2 G3b-F1: the project's setup command (kind "setup") runs in each new copy, so it names no folder of its own.
    if (row.kind === "setup") return [{ key: `check:${row.id}`, requestId: row.id, title: { key: `${K}setupTitle` }, what,
      lines: [{ key: `${K}setupNewCopies` }, { key: `${K}checkRuns` }, { key: `${K}checkOnce` }] }]
    return [{ key: `check:${row.id}`, requestId: row.id, title: { key: `${K}checkTitle` }, what,
      lines: [...what.folder ? [] : [{ key: `${K}cannotTellWhere` }], { key: `${K}checkRuns` }, { key: `${K}checkOnce` }] }]
  })
}

/** Who it came from (RV1 r3-3), as the app has it: an agent's title, the Coordinator, or a plain conversation. */
function fromLine(from: unknown): OwnerApprovalText {
  if (!record(from)) return { key: `${U}fromChat` }
  if (from.coordinator === true) return { key: `${U}fromCoordinator` }
  return text(from.title) ? { key: `${U}fromAgent`, values: { title: from.title } } : { key: `${U}fromAgentUntitled` }
}

/** K7.10: the actions whose outcome nobody knows; one still running is not asked about. */
export function codevalancheStudioOwnerUnknownActionCards(approvals: OwnerApprovals | null | undefined): OwnerUnknownActionCardSpec[] {
  return (approvals?.openActions ?? []).flatMap(row => {
    const what = codevalancheStudioOwnerActionWhat(row.action, { unreadableCall: "asCommand" })
    if (!what || !text(row.actionId) || row.state !== "unknown") return []
    return [{ key: `settle:${row.actionId}`, actionId: row.actionId, title: { key: `${U}title` }, what,
      lines: [...what.force ? [{ key: `${K}force` }] : [], fromLine(row.from), { key: `${U}line` }] }]
  })
}

/** What DECISIONS shows for these approvals, as one number: the top tab counts the same (SPEC-DECISIONS §2). */
export function codevalancheStudioOwnerApprovalCount(approvals: OwnerApprovals | null | undefined): number {
  // An update the Coordinator may not have got waits for the owner: nothing tells it again before they ask.
  // One it surely did not get is tried again by the app, once ("Te așteaptă", 21 Nov 2026).
  return codevalancheStudioOwnerUnknownActionCards(approvals).length + (approvals?.ownerCards ?? []).filter(codevalancheStudioOwnerCardWaitsForOwner).length
}

/**
 * n10 A3 UI 0002: one copy holds both reads (the approvals and the owner's cards). A read that failed
 * (null) keeps its part as last read; when neither was read the caller keeps its copy (null).
 */
export function mergeCodevalancheStudioOwnerCopy(previous: OwnerApprovals | null | undefined, approvals: OwnerApprovals | null,
  ownerCards: readonly CodevalancheStudioWakeGaveUpOwnerCard[] | null): OwnerApprovals | null {
  if (!approvals && !ownerCards) return null
  const { ownerCards: _kept, ...base } = approvals ?? previous ?? { openActions: [] }
  const copy = { ...base, ownerCards: ownerCards ?? previous?.ownerCards ?? [] }
  // A failed approvals read (even with fresh wake cards) retains both guards.
  if (!approvals || !previous?.closedActionIds?.length) return copy
  const closed = new Set(previous.closedActionIds)
  const closedActionIds: string[] = []
  const openActions = approvals.openActions.filter(row => {
    if (!text(row.actionId) || !closed.has(row.actionId)) return true
    closedActionIds.push(row.actionId)
    return false
  })
  return closedActionIds.length ? { ...copy, openActions, closedActionIds } : copy
}

/** The route's answer, read strictly: anything else is "nothing to show". */
export function readCodevalancheStudioOwnerApprovals(payload: unknown): OwnerApprovals | null {
  if (!record(payload) || payload.ok !== true) return null
  const list = (value: unknown) => Array.isArray(value) ? value.filter(record) : []
  const coordinator = Array.isArray(payload.ownerQuestions) || Array.isArray(payload.checkRequests) || Array.isArray(payload.routineProposals)
    ? { ownerQuestions: list(payload.ownerQuestions).filter(row => row.state === "open" && Array.isArray(row.options) && row.options.length >= 2) as unknown as ProjectsOwnerQuestion[],
      checkRequests: list(payload.checkRequests).filter(row => text(row.id) && text(row.command)) as unknown as ProjectsCheckRequest[],
      routineProposals: list(payload.routineProposals) as unknown as ProjectsRoutineProposal[],
      startPlan: record(payload.startPlan) && Array.isArray(payload.startPlan.parts) ? payload.startPlan as unknown as ProjectsStartPlan : null } : null
  return { openActions: list(payload.openActions), ...coordinator ? { coordinator } : {} }
}

export async function fetchCodevalancheStudioOwnerApprovals(workspaceId: string, signal?: AbortSignal): Promise<OwnerApprovals | null> {
  // A list: studioRequest's 15 s limit, joined to the caller's cancel.
  const answer = await studioRequest(codevalancheRoutePath("/api/codevalanche/workspaces/:param/projects/approvals", workspaceId), { cache: "no-store", credentials: "same-origin", signal })
  // An app without the route (before S3), a refusal or no answer: nothing to show.
  return answer.ok ? readCodevalancheStudioOwnerApprovals(answer.body) : null
}
