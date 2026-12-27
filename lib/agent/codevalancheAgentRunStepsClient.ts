import { runStepsRequest } from "../generated/contracts/workspace-routes/workspace-reads.ts"
import {
  parseCodevalancheAgentRunStepsSnapshot,
  type CodevalancheAgentRunStepsSnapshot,
} from "./codevalancheAgentRunSteps.ts"
import {
  CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS,
  parseCodevalancheAgentSubagentSummary,
  parseCodevalancheAgentSubagentTranscript,
  type CodevalancheAgentSubagentSummary,
  type CodevalancheAgentSubagentTranscript,
} from "./codevalancheAgentSubagentTranscripts.ts"
import { SUBAGENT_ID_UTF16 } from "../generated/contracts/wire-constants/wire-constants.ts"
import { isRecord } from "../isRecord.ts"
import { studioFetch } from "../client-runtime/studioRequest.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/**
 * The one request for a finished turn's steps: the run's rows, folded on the
 * server (`GET /api/codevalanche-desktop/agent/runs/{runId}/steps`), asked for
 * only when a person opens the turn's steps -- never when a conversation opens.
 */
export type CodevalancheAgentRunStepsFetch = (input: string, init?: RequestInit) => Promise<Response>

type StepsFailure = { ok: false; kind: "refused" | "invalid" | "unavailable"; error: string }

export type CodevalancheAgentRunStepsFetchResult =
  | { ok: true; snapshot: CodevalancheAgentRunStepsSnapshot }
  | (StepsFailure & { partial?: CodevalancheAgentRunStepsSnapshot })

function buildCodevalancheAgentRunStepsPath(runId: string): string {
  return codevalancheRoutePath(runStepsRequest.path, runId)
}

export async function fetchCodevalancheAgentRunSteps(
  runId: string,
  fetchImpl: CodevalancheAgentRunStepsFetch = studioFetch,
): Promise<CodevalancheAgentRunStepsFetchResult> {
  const record = await readStepsRouteRecord(fetchImpl, buildCodevalancheAgentRunStepsPath(runId), runId)
  if (!record.ok) return record
  const raw = record.body.steps
  const snapshot = parseCodevalancheAgentRunStepsSnapshot(raw)
  const invalid = { ok: false as const, kind: "invalid" as const, error: "steps_response_invalid" }
  if (!snapshot || !isRecord(raw) || !Array.isArray(raw.steps) ||
      (raw.runId != null && raw.runId !== runId)) return invalid
  if (snapshot.steps.length === raw.steps.length) return { ok: true, snapshot }
  // Missing steps cannot prove settlement. A history view may still present
  // the steps it could read, without replacing an earlier complete snapshot.
  return snapshot.steps.length ? { ...invalid, partial: { ...snapshot, settled: false } } : invalid
}

/**
 * 11 Oct 2026: one subagent's transcript (`?${runStepsRequest.child}=<id>`), asked for when a
 * person opens an agent this session did not stream, and every agent's state,
 * time and size (`?${runStepsRequest.children}=${runStepsRequest.summary}`), asked for when a finished turn's agent
 * list is opened.
 */
export type CodevalancheAgentSubagentTranscriptFetchResult =
  | { ok: true; transcript: CodevalancheAgentSubagentTranscript }
  | StepsFailure

export type CodevalancheAgentSubagentSummariesFetchResult =
  | { ok: true; subagents: CodevalancheAgentSubagentSummary[] }
  | (StepsFailure & { partial?: CodevalancheAgentSubagentSummary[] })

export async function fetchCodevalancheAgentSubagentTranscript(
  runId: string,
  childId: string,
  fetchImpl: CodevalancheAgentRunStepsFetch = studioFetch,
): Promise<CodevalancheAgentSubagentTranscriptFetchResult> {
  if (typeof childId !== "string" || !childId.trim() || childId.length > SUBAGENT_ID_UTF16 || /[\uD800-\uDFFF]/u.test(childId)) {
    return { ok: false, kind: "invalid", error: "steps_query_invalid" }
  }
  const record = await readStepsRouteRecord(fetchImpl, `${buildCodevalancheAgentRunStepsPath(runId)}?subagent=${encodeURIComponent(childId)}`, runId)
  if (!record.ok) return record
  const transcript = parseCodevalancheAgentSubagentTranscript(record.body.transcript)
  return transcript && transcript.childId === childId.trim() ? { ok: true, transcript } : { ok: false, kind: "invalid", error: "subagent_response_invalid" }
}

export async function fetchCodevalancheAgentSubagentSummaries(
  runId: string,
  fetchImpl: CodevalancheAgentRunStepsFetch = studioFetch,
): Promise<CodevalancheAgentSubagentSummariesFetchResult> {
  const record = await readStepsRouteRecord(fetchImpl, `${buildCodevalancheAgentRunStepsPath(runId)}?subagents=summary`, runId)
  if (!record.ok) return record
  const rows = record.body.subagents
  if (!Array.isArray(rows) || rows.length > CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS.children) {
    return { ok: false, kind: "invalid", error: "subagents_response_invalid" }
  }
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const row of rows) {
    if (!isRecord(row) || typeof row.childId !== "string") continue
    const id = row.childId.trim()
    if (seen.has(id)) repeated.add(id)
    seen.add(id)
  }
  const subagents: CodevalancheAgentSubagentSummary[] = []
  for (const row of rows) {
    const summary = parseCodevalancheAgentSubagentSummary(row)
    if (summary && !repeated.has(summary.childId.trim())) subagents.push(summary)
  }
  return subagents.length === rows.length ? { ok: true, subagents }
    : { ok: false, kind: "invalid", error: "subagents_response_invalid", partial: subagents }
}

async function readStepsRouteRecord(
  fetchImpl: CodevalancheAgentRunStepsFetch,
  path: string,
  runId: string,
): Promise<{ ok: true; body: Record<string, unknown> } | StepsFailure> {
  const init: RequestInit = { cache: "no-store", method: runStepsRequest.method }
  const response = fetchImpl === studioFetch
    ? await studioFetch(path, init, runStepsRequest.timeoutMs)
    : await fetchImpl(path, init)
  const failed = "steps_request_failed_" + response.status
  if (response.status === 405 || response.status === 501) return { ok: false, kind: "unavailable", error: failed }
  let body: unknown
  try { body = await response.json() } catch { return { ok: false, kind: "invalid", error: failed } }
  const record = isRecord(body) ? body : null
  if (!response.ok && record && record.ok !== true && typeof record.error === "string" && record.error) {
    const missing = response.status === runStepsRequest.notFound &&
      (record.code === "route_not_found" || record.code === "engine_route_not_found")
    return { ok: false, kind: missing ? "unavailable" : "refused", error: record.error }
  }
  if (!response.ok || response.status !== runStepsRequest.status || !record || record.ok !== true ||
      "error" in record || ("runId" in record && record.runId !== runId)) {
    return { ok: false, kind: "invalid", error: "steps_response_invalid" }
  }
  return { ok: true, body: record }
}
