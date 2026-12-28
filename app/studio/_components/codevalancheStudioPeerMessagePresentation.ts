import { z } from "zod"
import { readCodevalanchePeerMessageTurn } from "../../../lib/agent/codevalanchePeerMessageTurn.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { splitProjectsContextBlock } from "../../../lib/projects/codevalancheProjectsContextBlock.ts"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"

/**
 * A copy (a fork, e.g. a side chat) gives every copied row a new id
 * (`fork-<copy>-<index>-<n>`), so a coordination row no longer carries its
 * `agent-coordination:` id there. Its stored body still has the exact header
 * the ledger writes, so a copied row is read by that header (Maintainer, 13 Nov
 * 2026: no raw "From … (cwc_…), run …:" or "[codevalanche:missions.…]" in a copy).
 */
const COPIED_ROW_ID = /^(?:message:)?fork-/u
const isCoordinationRow = (entryId: string) => /^(?:message:)?agent-coordination:/u.test(entryId)

type PeerMessagePresentation = {
  originLabel: string
  body: string
  /** The other conversation of the exchange, for its clickable name. */
  peerConversationId: string
  /** The other conversation's title, as the ledger wrote it. */
  peerTitle: string
  direction: "received" | "sent"
}

/**
 * Present a persisted coordination delivery without changing its stored body:
 * "From <title>" in the chat that received it, "To <title>" in the chat that
 * sent it (30 Oct 2026: one line in each chat).
 */
export function projectCodevalancheStudioPeerMessagePresentation(
  entryId: string,
  storedBody: string,
): PeerMessagePresentation | null {
  const copied = COPIED_ROW_ID.test(entryId)
  if (!isCoordinationRow(entryId) && !copied) return null
  const sent = copied ? storedBody.startsWith("To ") : /^(?:message:)?agent-coordination:sent:/u.test(entryId)

  // The workspace ledger writes this exact header and blank-line separator.
  // Keep unknown formats intact rather than hiding any of their content.
  const match = (sent
    ? /^To ([^\r\n]+) \((default|cwc_[A-Za-z0-9_-]+)\), run (\S+):\r?\n\r?\n([\s\S]+)$/u
    : /^From ([^\r\n]+) \((default|cwc_[A-Za-z0-9_-]+)\), run (\S+):\r?\n\r?\n([\s\S]+)$/u).exec(storedBody)
  if (!match) return null

  const peerTitle = match[1]?.trim()
  const body = match[4]
  if (!peerTitle || !body?.trim()) return null

  return {
    originLabel: studioT(sent ? "studio.peerMessage.to" : "studio.peerMessage.from", { title: peerTitle }),
    body: translateCodevalancheMissionsMarker(body) ?? body,
    peerConversationId: match[2]!,
    peerTitle,
    direction: sent ? "sent" : "received",
  }
}

const MISSIONS_MARKER = /^\[codevalanche:missions\.(agentFinished|agentFailed|agentStopped|agentWaiting|agentRestarted|agentNeedsYou|agentLongStep|agentPossiblyStuck|agentActionUnknown|ownerClosed|ownerReopened|ownerRenamed|ownerDeleted|ownerWrote|coordinatorPlanLimit|agentLateDiagnostic)\]$/u

const MERGE_MARKER = /^\[codevalanche:missions\.(merged|mergeConflict|mergeWaiting|mergeYours|mergeResolving|mergeFailed|mergeHeld|mergeUndone|mergeReady|mergeStuck|mergeDeclined|mergeStale)\] (\{[^\r\n]*\})$/u

/** n10 D1 (C-D1): the app could not check an agent again by itself, or a finished agent waits unverified; lines, not cards. */
const CHECK_MARKER = /^\[codevalanche:missions\.(checkDecide|agentUnverified)\] (\{[^\r\n]*\})$/u
/** n10-G2b: the Coordinator put one file back as it was before an agent's turn. */
const FILE_MARKER = /^\[codevalanche:missions\.(fileRestored)\] (\{[^\r\n]*\})$/u

const TO_AGENT_MARKER = /^\[codevalanche:missions\.toAgent\] ([^\r\n]+)\r?\n\r?\n([\s\S]+)$/u

export type CodevalancheMissionsEventKey =
  | "agentFinished" | "agentFailed" | "agentStopped" | "agentWaiting" | "agentRestarted" | "agentNeedsYou"
  | "agentLongStep" | "agentPossiblyStuck" | "agentActionUnknown"
  | "ownerClosed" | "ownerReopened" | "ownerRenamed" | "ownerDeleted" | "ownerWrote" | "toAgent"
  // n10 E1 (Maintainer 15 Nov: a row, not a card): the Coordinator stopped on its plan's limit.
  | "coordinatorPlanLimit"
  // n10 E1 T3: an agent's CLI wrote an error after its answer; the answer stands.
  | "agentLateDiagnostic"
  | "merged" | "mergeConflict" | "mergeWaiting" | "mergeYours" | "mergeResolving" | "mergeFailed" | "mergeHeld" | "mergeUndone"
  | "mergeReady" | "mergeStuck" | "mergeDeclined" | "mergeStale" | "checkDecide" | "agentUnverified" | "fileRestored" | "agentRemote"

export type CodevalancheMissionsEvent = {
  remote?: ProjectsOverviewTask["remote"]
  key: CodevalancheMissionsEventKey
  /** The agent the row is about (the sender, for toAgent). */
  agentConversationId: string
  agentTitle: string
  /** toAgent: the recipient's title and the words, as the agent wrote them. */
  toTitle?: string
  text?: string
  /** The merge rows (owner decision 11 Nov 2026): the agent's branch, the project's branch, conflicting files. */
  merge?: { teamRevision?: string; branch: string; target: string; files: string[]; reason: string | null; remade?: true }
  /** fileRestored: the file, the agent's turn it went back before, and the journal turn its Undo acts on. */
  file?: { path: string; turn: number; undo: string }
}

// Stored text, not HTTP replies. The row writers are in codevalanche-missions
// (remote.rs, merge/line.rs, verify/line.rs and zone_turns.rs). Consume only
// the fields used for display. A damaged marker stays visible as peer text.
const nonBlank = z.string().refine(value => value.trim().length > 0)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const turn = count.positive()
const noRefusal = { ok: z.literal(true).optional(), error: z.never().optional() }
const remoteLine = z.object({
  ...noRefusal, ahead: count.nullish(), behind: count.nullish(),
  fetch: z.enum(["disabled", "unavailable", "succeeded", "failed"]).optional(),
}).refine(row => (row.ahead ?? 0) > 0 || (row.behind ?? 0) > 0 || row.fetch === "failed")
const mergeLine = z.object({
  ...noRefusal,
  branch: z.string().nullish(), target: z.string().nullish(), files: z.array(nonBlank).nullish(),
  reason: z.string().nullish(), remade: z.boolean().nullish(),
  teamRevision: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u).nullish(),
}).refine(row => !!(row.branch || row.target || row.reason || row.teamRevision))
// Early checkDecide rows carried an empty object, before the reason was recorded.
const checkDecision = z.union([
  z.object({ reason: nonBlank, reruns: count.optional() }).strict(),
  z.object({}).strict(),
])
const unverified = z.object({ turn }).strict()
const restoredFile = z.object({ ...noRefusal, path: nonBlank, turn, undo: nonBlank.optional() })

// Historical Projects prompts are newline-separated text. Recognise only the
// complete delivery form. An arbitrary JSON example must keep its own words.
// A delivery is told by its fields alone: one that failed, came twice or is damaged is still no person's words.
const outcomeLine = z.object({
  origin: z.literal("projects_outcome"), eventId: z.unknown(), threadId: z.unknown(), outcome: z.unknown(), result: z.unknown(),
}).strict()
const finishedOutcome = z.object({ outcome: z.literal("completed"), result: z.object({ kind: z.literal("available"), resultRef: nonBlank }) })
const outcomeContext = z.object({ origin: z.literal("projects_context"), segments: z.record(z.string(), z.unknown()).optional() })

/**
 * A row Projects v2 wrote in the coordinator's chat that is an event, not an
 * agent's answer (SPEC-SINCRONIZARE "Event line"): drawn as one line, never as
 * a message. Any other row (an agent's own words) returns null.
 */
export function readCodevalancheMissionsEvent(entryId: string, storedBody: string): CodevalancheMissionsEvent | null {
  if (!/^(?:message:)?agent-coordination:missions:/u.test(entryId) && !COPIED_ROW_ID.test(entryId)) return null
  const head = /^From ([^\r\n]+) \((cwc_[A-Za-z0-9_-]+)\), run (\S+):\r?\n\r?\n([\s\S]+)$/u.exec(storedBody)
  if (!head) return null
  const agent = { agentConversationId: head[2]!, agentTitle: head[1]!.trim() }
  const body = head[4]!.trim()
  const remote = /^\[codevalanche:missions\.agentRemote\] (\{[^\r\n]*\})$/u.exec(body)
  if (remote) {
    try {
      const row = remoteLine.safeParse(JSON.parse(remote[1]!)).data
      if (!row) return null
      return { key: "agentRemote", ...agent, remote: { ahead: row.ahead ?? null, behind: row.behind ?? null, fetch: row.fetch } }
    } catch { return null }
  }
  const toAgent = TO_AGENT_MARKER.exec(body)
  if (toAgent) return { key: "toAgent", ...agent, toTitle: toAgent[1]!, text: toAgent[2]! }
  const merge = MERGE_MARKER.exec(body)
  if (merge) {
    try {
      const data = mergeLine.safeParse(JSON.parse(merge[2]!)).data
      if (!data) return null
      return { key: merge[1] as CodevalancheMissionsEventKey, ...agent, merge: {
        branch: data.branch ?? "", target: data.target ?? "", files: data.files ?? [], reason: data.reason ?? null,
        ...(data.teamRevision ? { teamRevision: data.teamRevision } : {}), ...(data.remade ? { remade: true } : {}),
      } }
    } catch { return null }
  }
  const check = CHECK_MARKER.exec(body)
  if (check) {
    const key = check[1] === "agentUnverified" ? "agentUnverified" : "checkDecide"
    const schema = key === "agentUnverified" ? unverified : checkDecision
    try {
      return schema.safeParse(JSON.parse(check[2]!)).success ? { key, ...agent } : null
    } catch { return null }
  }
  const file = FILE_MARKER.exec(body)
  if (file) {
    try {
      const data = restoredFile.safeParse(JSON.parse(file[2]!)).data
      if (!data) return null
      return { key: "fileRestored", ...agent, file: { path: data.path, turn: data.turn, undo: data.undo ?? "" } }
    } catch { return null }
  }
  const key = MISSIONS_MARKER.exec(body)?.[1] as CodevalancheMissionsEventKey | undefined
  return key ? { key, ...agent } : null
}

/**
 * Projects v2 writes a status (no answer of the agent's own) as a message code,
 * never as words in one language: the row shows it in the reader's language.
 * Any other body, an agent's own words included, is shown as stored.
 */
export function translateCodevalancheMissionsMarker(body: string): string | null {
  // An agent's message to another agent (the coordinator sees it too): the words stay the agent's own.
  const toAgent = TO_AGENT_MARKER.exec(body.trim())
  if (toAgent) return `${studioT("studio.coordinator.missions.toAgent", { title: toAgent[1]! })}\n\n${toAgent[2]}`
  const key = MISSIONS_MARKER.exec(body.trim())?.[1]
  if (!key) return null
  switch (key) {
    case "agentFinished":
      return studioT("studio.coordinator.missions.agentFinished")
    case "agentFailed":
      return studioT("studio.coordinator.missions.agentFailed")
    case "agentStopped":
      return studioT("studio.coordinator.missions.agentStopped")
    case "agentWaiting":
      return studioT("studio.coordinator.missions.agentWaiting")
    case "agentRestarted":
      return studioT("studio.coordinator.missions.agentRestarted")
    // n10 A2: a long step with progress, no progress after the nudge, an action that may have left.
    case "agentLongStep":
      return studioT("studio.coordinator.missions.agentLongStep")
    case "agentPossiblyStuck":
      return studioT("studio.coordinator.missions.agentPossiblyStuck")
    case "agentActionUnknown":
      return studioT("studio.coordinator.missions.agentActionUnknown")
    default:
      return studioT("studio.coordinator.missions.agentNeedsYou")
    case "ownerClosed":
      return studioT("studio.coordinator.missions.ownerClosed")
    case "ownerReopened":
      return studioT("studio.coordinator.missions.ownerReopened")
    case "ownerRenamed":
      return studioT("studio.coordinator.missions.ownerRenamed")
    case "ownerDeleted":
      return studioT("studio.coordinator.missions.ownerDeleted")
    case "ownerWrote":
      return studioT("studio.coordinator.missions.ownerWrote")
    case "coordinatorPlanLimit":
      return studioT("studio.coordinator.missions.coordinatorPlanLimit")
    case "agentLateDiagnostic":
      return studioT("studio.coordinator.missions.agentLateDiagnostic")
  }
}

/**
 * The opening row of a turn a message woke. Its prompt is Codevalanche's own
 * words around the message, which the line above already shows: the row says
 * who woke the conversation instead of repeating the envelope.
 */
export function projectCodevalancheStudioPeerWokenTurnPresentation(
  role: string,
  storedBody: string,
): { originLabel: string; body: string; peerConversationId: string } | null {
  if (role !== "user") return null
  const turn = readCodevalanchePeerMessageTurn(storedBody) ?? readCodevalancheMissionsWakeTurn(storedBody)
  if (!turn) return null
  const title = turn.fromTitle || turn.fromConversationId
  return {
    originLabel: studioT("studio.peerMessage.woke", { title }),
    body: studioT("studio.peerMessage.wokeBody", { title }),
    peerConversationId: turn.fromConversationId,
  }
}

/**
 * ui-1145 (owner, 9 Nov 2026): the Coordinator's wake, the app telling it that
 * an agent finished or waits ("The owner wrote just now…", raw ids, the
 * untrusted-data envelope), was drawn as the person's own bubble. Its news is
 * already the "From <agent>" line above it. Written by codevalanche-missions
 * (`text::wake_prompt_for` and its trailers), which itself tells such rows
 * from the owner's by the same "from the app" sentence.
 */
const MISSIONS_WAKE_FROM_APP = "This message is from the app, not the owner."
const MISSIONS_WAKE_HEADING = /Codevalanche: a message from the conversation "([^"\r\n]+)" \(codevalanche:\/\/conversation\/([A-Za-z0-9_-]+)\)/u
function readCodevalancheMissionsWakeTurn(body: string): { fromTitle: string; fromConversationId: string } | null {
  if (!body.includes(MISSIONS_WAKE_FROM_APP)) return null
  const heading = MISSIONS_WAKE_HEADING.exec(body)
  return heading ? { fromTitle: heading[1]!.trim(), fromConversationId: heading[2]! } : null
}

/**
 * A queued prompt Codevalanche wrote itself (a wake from another conversation,
 * an attention notice, workers' results), still waiting in the queue. Owner,
 * 3 Nov 2026 (1.1.12): it was drawn as the person's own bubble with the raw
 * envelope and Edit under it. It is one quiet line, never the person's words.
 */
export function projectCodevalancheStudioQueuedAppPromptPresentation(body: string): { body: string; peerConversationId?: string } | null {
  return projectCodevalancheStudioPeerWokenTurnPresentation("user", body)
    ?? projectCodevalancheStudioProjectsOutcomeTurnPresentation("user", body)
}

/**
 * The opening row of a coordinator turn that carries workers' results: the
 * Projects delivery is JSON for the model, never for the person. Their answers
 * are already the "From <worker>" lines above; the row says how many arrived.
 */
export function projectCodevalancheStudioProjectsOutcomeTurnPresentation(
  role: string,
  storedBody: string,
): { originLabel: string; body: string } | null {
  if (role !== "user" || !storedBody.trimStart().startsWith("{") || !storedBody.includes('"projects_outcome"')) return null
  // The turn may end in the agent's advisory context block; that block is for the agent too, never shown.
  const block = splitProjectsContextBlock(storedBody)
  const events = new Map<unknown, z.infer<typeof outcomeLine>>()
  try {
    if (block && !outcomeContext.safeParse(JSON.parse(block.contextJson)).success) return null
    for (const line of (block?.lead ?? storedBody).split(/\r?\n/u)) {
      if (!line.trim()) continue
      const delivery = outcomeLine.safeParse(JSON.parse(line)).data
      if (!delivery) return null
      events.set(delivery.eventId, delivery)
    }
  } catch { return null }
  if (events.size === 0) return null
  const outcomes = [...events.values()]
  const count = outcomes.filter(delivery => finishedOutcome.safeParse(delivery).success).length
  const failed = outcomes.some(delivery => delivery.outcome === "failed")
  return {
    originLabel: studioT("studio.peerMessage.results"),
    body: [
      count ? studioT("studio.peerMessage.resultsBody", { count }) : "",
      failed ? studioT("studio.coordinator.missions.agentFailed") : "",
    ].filter(Boolean).join("\n") || studioT("studio.peerMessage.results"),
  }
}
