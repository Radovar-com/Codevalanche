import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { artifactKind, workspaceArtifactRecordKey, type WorkspaceArtifact } from "../../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import type { CodevalanchePreviewInspectorRect } from "../../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import type { DiffLine } from "./codevalancheStudioDiffModel.ts"

/**
 * F07: one result as itself. A result is its place (the project, or its agent's copy) and its path; a version of it
 * is a content the agents' turns kept. Everything asked here names both, so one file is never answered for another.
 */
type ResultVersion = { digest: string; atMs: number; turn: string | null }
export type ResultDetails = {
  missing: boolean; size: number | null; modifiedAtMs: number | null
  /** The content the file has now; null when it is gone or too large to keep versions of. */
  current: string | null
  /** Newest first; empty when nothing kept this file's history. */
  versions: ResultVersion[]
  asked: { text: string | null; messageId: string | null }
  /** The version `asked` is about; null: the file as it is now. */
  of: string | null
  /** Versions may exist that could not be read. */
  historyUnread: boolean
}
export type ResultRefusal = "gone" | "versionGone" | "changed" | "inUse" | "tooLarge" | "failed"

/** One side of a comparison: which result, and which of its versions (null: as it is now). `seen`: what the file held when that version was picked. */
export type ResultSide = { row: WorkspaceArtifact; version: string | null; seen?: string | null }
export type ResultComparison = { a: ResultSide; b: ResultSide; chosen: "a" | "b" }

export class ResultError extends Error {
  readonly refusal: ResultRefusal
  constructor(refusal: ResultRefusal) { super(refusal); this.refusal = refusal }
}
const REFUSALS: Readonly<Record<string, ResultRefusal>> = {
  artifact_missing: "gone", artifact_version_gone: "versionGone", artifact_changed: "changed", artifact_in_use: "inUse", artifact_too_large: "tooLarge",
  artifact_restore_failed: "failed", artifact_scope_invalid: "failed",
}

const place = (row: WorkspaceArtifact): Record<string, string> => ({ path: row.path,
  ...(row.conversationId ? { artifactConversationId: row.conversationId } : {}), ...(row.fromAgentCopy ? { artifactFromCopy: "1" } : {}) })
const address = (workspaceId: string) => codevalancheRoutePath("/api/codevalanche/workspaces/:param/artifact-versions", workspaceId)

/** The file's own bytes, from its own place. `stamp` only makes a changed file a new address. */
export function resultFileUrl(workspaceId: string, row: WorkspaceArtifact, version: string | null, stamp: string | number | null = null): string {
  return `${address(workspaceId)}?${new URLSearchParams({ expectedWorkspaceId: workspaceId, ...place(row), view: "file", ...(version ? { version } : stamp === null ? {} : { v: String(stamp) }) })}`
}

async function request(url: string, init: RequestInit): Promise<Response> {
  const response = await requestCodevalancheRoute(url, { cache: "no-store", ...init, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS })
  if (response.ok) return response
  let code: unknown
  try { code = (await response.json() as { code?: unknown } | null)?.code } catch { code = "unreadable" }
  throw new ResultError(typeof code === "string" && REFUSALS[code] || "failed")
}

export async function readResultDetails(workspaceId: string, { row, version }: ResultSide, signal?: AbortSignal): Promise<ResultDetails> {
  const response = await request(`${address(workspaceId)}?${new URLSearchParams({ expectedWorkspaceId: workspaceId, ...place(row), ...(version ? { version } : {}) })}`, { signal })
  const body = await response.json() as Record<string, unknown>
  if (body.workspaceId !== workspaceId || body.path !== row.path || !Array.isArray(body.versions)) throw new ResultError("failed")
  const asked = body.asked as { text?: unknown; messageId?: unknown } | null
  const number = (value: unknown) => typeof value === "number" ? value : null
  return {
    missing: body.missing === true, size: number(body.size), modifiedAtMs: number(body.modifiedAtMs), current: typeof body.current === "string" ? body.current : null,
    versions: (body.versions as Partial<ResultVersion>[]).flatMap(version => typeof version?.digest === "string" && typeof version.atMs === "number"
      ? [{ digest: version.digest, atMs: version.atMs, turn: typeof version.turn === "string" ? version.turn : null }] : []),
    asked: { text: typeof asked?.text === "string" && asked.text.trim() ? asked.text : null, messageId: typeof asked?.messageId === "string" ? asked.messageId : null },
    of: version, historyUnread: body.historyUnread === true,
  }
}

/** What tells one content of the file from another; its time, where no digest was kept. */
export const contentMark = (details: ResultDetails) => details.current ?? (details.missing ? null : `at:${details.modifiedAtMs}`)

/** The text of a result; null when its bytes are not text. */
export async function readResultText(workspaceId: string, side: ResultSide, signal?: AbortSignal): Promise<string | null> {
  const bytes = await (await request(resultFileUrl(workspaceId, side.row, side.version), { signal })).arrayBuffer()
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes) } catch { return null }
}

/** Puts a version back, only over the content the person had in front of them. */
export async function restoreResultVersion(workspaceId: string, row: WorkspaceArtifact, version: string, seen: string | null, requestId: string): Promise<void> {
  await request(address(workspaceId), { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "restore", expectedWorkspaceId: workspaceId, ...place(row), version, seen, requestId }) })
}

/** The results that are variants of each other: the same path, made in more than one place. Newest group first. */
export function resultVariants(rows: readonly WorkspaceArtifact[]): WorkspaceArtifact[][] {
  const groups = new Map<string, WorkspaceArtifact[]>()
  for (const row of rows) groups.set(row.path, [...groups.get(row.path) ?? [], row])
  return [...groups.values()].filter(group => new Set(group.map(workspaceArtifactRecordKey)).size > 1)
}

/** What a result can be compared with: its variants first, then the others of its kind. */
export function comparableResults(rows: readonly WorkspaceArtifact[], row: WorkspaceArtifact): WorkspaceArtifact[] {
  const kind = artifactKind(row.path), key = workspaceArtifactRecordKey(row)
  const others = rows.filter(other => artifactKind(other.path) === kind && workspaceArtifactRecordKey(other) !== key)
  return [...others.filter(other => other.path === row.path), ...others.filter(other => other.path !== row.path)]
}

const DIFF_LINES = 20_000, DIFF_EDITS = 2_000
/** Line by line (Myers); null when the two differ too much for that to say anything. */
export function resultDifferences(before: string, after: string): DiffLine[] | null {
  const a = before.split(/\r?\n/u), b = after.split(/\r?\n/u)
  if (a.length > DIFF_LINES || b.length > DIFF_LINES) return null
  let start = 0, endA = a.length, endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const n = endA - start, m = endB - start, trace: Int32Array[] = []
  const max = Math.min(n + m, DIFF_EDITS), offset = max + 1
  const reach = new Int32Array(2 * max + 3)
  let edits = -1
  search: for (let d = 0; d <= max; d++) {
    trace.push(reach.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && reach[offset + k - 1]! < reach[offset + k + 1]!) ? reach[offset + k + 1]! : reach[offset + k - 1]! + 1
      while (x < n && x - k < m && a[start + x] === b[start + x - k]) x++
      reach[offset + k] = x
      if (x >= n && x - k >= m) { edits = d; break search }
    }
  }
  if (edits < 0) return null
  const middle: DiffLine[] = []
  let x = n, y = m
  for (let d = edits; d > 0; d--) {
    const row = trace[d]!, at = (k: number) => row[k + d + 1]!, k = x - y
    const from = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const fromX = at(from), added = from === k + 1, common = added ? fromX : fromX + 1
    while (x > common) { middle.push({ type: "context", value: a[start + --x]! }); y-- }
    middle.push(added ? { type: "add", value: b[start + --y]! } : { type: "remove", value: a[start + --x]! })
  }
  while (x > 0 && y > 0) { middle.push({ type: "context", value: a[start + --x]! }); y-- }
  const context = (value: string): DiffLine => ({ type: "context", value })
  return [...a.slice(0, start).map(context), ...middle.reverse(), ...a.slice(endA).map(context)]
}

/** The part of a picture a note is about, in percent of its size. */
export type ResultRegion = CodevalanchePreviewInspectorRect
/** A note being written: it belongs to the content that was on screen when it was started. */
export type ResultNote = { text: string; version: string | null; atMs: number | null; quote: string | null; region: ResultRegion | null }

const notes = new Map<string, ResultNote>()
const noteKey = (workspaceId: string, row: WorkspaceArtifact) => JSON.stringify([workspaceId, workspaceArtifactRecordKey(row)])
/** Kept while the window lives, so going to the author and back does not lose it. */
export const readResultNote = (workspaceId: string, row: WorkspaceArtifact) => notes.get(noteKey(workspaceId, row)) ?? null
export function keepResultNote(workspaceId: string, row: WorkspaceArtifact, note: ResultNote | null) {
  if (note) notes.set(noteKey(workspaceId, row), note)
  else notes.delete(noteKey(workspaceId, row))
}

/** A rectangle dragged in either direction, inside the picture; null when it is only a click. */
export function resultRegion(from: { x: number; y: number }, to: { x: number; y: number }): ResultRegion | null {
  const clamp = (value: number) => Math.min(100, Math.max(0, value)), round = (value: number) => Math.round(value * 10) / 10
  const [left, right] = [clamp(from.x), clamp(to.x)].sort((a, b) => a - b) as [number, number], [top, bottom] = [clamp(from.y), clamp(to.y)].sort((a, b) => a - b) as [number, number]
  return right - left < 1 || bottom - top < 1 ? null : { left: round(left), top: round(top), width: round(right - left), height: round(bottom - top) }
}
