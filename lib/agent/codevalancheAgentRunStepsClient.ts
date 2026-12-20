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
import { studioFetch } from "../client-runtime/studioRequest.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/**
 * The one request for a finished turn's steps: the run's rows, folded on the
 * server (`GET /api/codevalanche-desktop/agent/runs/{runId}/steps`), asked for
 * only when a person opens the turn's steps -- never when a conversation opens.
 */
export type CodevalancheAgentRunStepsFetch = (input: string, init?: RequestInit) => Promise<Response>

export type CodevalancheAgentRunStepsFetchResult =
  | { ok: true; snapshot: CodevalancheAgentRunStepsSnapshot }
  | { ok: false; error: string }

function buildCodevalancheAgentRunStepsPath(runId: string): string {
  return codevalancheRoutePath("/api/codevalanche-desktop/agent/runs/:param/steps", runId)
}

export async function fetchCodevalancheAgentRunSteps(
  runId: string,
  fetchImpl: CodevalancheAgentRunStepsFetch = studioFetch,
): Promise<CodevalancheAgentRunStepsFetchResult> {
  const response = await fetchImpl(buildCodevalancheAgentRunStepsPath(runId), { cache: "no-store" })
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null
  if (!response.ok || !record || record.ok !== true) {
    const error = typeof record?.error === "string" && record.error ? record.error : `steps_request_failed_${response.status}`
    return { ok: false, error }
  }
  const snapshot = parseCodevalancheAgentRunStepsSnapshot(record.steps)
  return snapshot ? { ok: true, snapshot } : { ok: false, error: "steps_response_invalid" }
}

/**
 * 11 Oct 2026: one subagent's transcript (`?subagent=<id>`), asked for when a
 * person opens an agent this session did not stream, and every agent's state,
 * time and size (`?subagents=summary`), asked for when a finished turn's agent
 * list is opened.
 */
export type CodevalancheAgentSubagentTranscriptFetchResult =
  | { ok: true; transcript: CodevalancheAgentSubagentTranscript }
  | { ok: false; error: string }

export type CodevalancheAgentSubagentSummariesFetchResult =
  | { ok: true; subagents: CodevalancheAgentSubagentSummary[] }
  | { ok: false; error: string }

export async function fetchCodevalancheAgentSubagentTranscript(
  runId: string,
  childId: string,
  fetchImpl: CodevalancheAgentRunStepsFetch = studioFetch,
): Promise<CodevalancheAgentSubagentTranscriptFetchResult> {
  const record = await readStepsRouteRecord(fetchImpl, `${buildCodevalancheAgentRunStepsPath(runId)}?subagent=${encodeURIComponent(childId)}`)
  if (!record.ok) return record
  const transcript = parseCodevalancheAgentSubagentTranscript(record.body.transcript)
  return transcript ? { ok: true, transcript } : { ok: false, error: "subagent_response_invalid" }
}

export async function fetchCodevalancheAgentSubagentSummaries(
  runId: string,
  fetchImpl: CodevalancheAgentRunStepsFetch = studioFetch,
): Promise<CodevalancheAgentSubagentSummariesFetchResult> {
  const record = await readStepsRouteRecord(fetchImpl, `${buildCodevalancheAgentRunStepsPath(runId)}?subagents=summary`)
  if (!record.ok) return record
  if (!Array.isArray(record.body.subagents)) return { ok: false, error: "subagents_response_invalid" }
  const subagents = record.body.subagents
    .slice(0, CODEVALANCHE_AGENT_SUBAGENT_TRANSCRIPT_LIMITS.children)
    .map(parseCodevalancheAgentSubagentSummary)
    .filter((summary): summary is CodevalancheAgentSubagentSummary => summary !== null)
  return { ok: true, subagents }
}

async function readStepsRouteRecord(
  fetchImpl: CodevalancheAgentRunStepsFetch,
  path: string,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: string }> {
  const response = await fetchImpl(path, { cache: "no-store" })
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null
  if (!response.ok || !record || record.ok !== true) {
    return { ok: false, error: typeof record?.error === "string" && record.error ? record.error : `steps_request_failed_${response.status}` }
  }
  return { ok: true, body: record }
}
