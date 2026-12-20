/**
 * Synthetic signed agent journals for the archive compaction tests (A, owner
 * 12 Oct 2026). Never the owner's data: every journal is generated here, in a
 * root the caller made under the isolated test root.
 *
 * `writeSyntheticAgentJournal` signs lines exactly as an append does (same audit
 * entry builder, same head and anchor), but streams them to disk in batches
 * instead of paying an fsync per event, so a journal of tens of MB is built in
 * seconds with bounded memory.
 */
import fs from "node:fs"

import {
  initializeCodevalancheAgentDurableEventLog,
  resolveCodevalancheAgentDurableEventLogPaths,
  type CodevalancheAgentDurableEventLogPaths,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  buildCodevalancheAgentDurableEventAuditEntry,
  buildCodevalancheAgentDurableEventLogHead,
  readCodevalancheAgentDurableEventLogAuditSecret,
  serializeCodevalancheAgentDurableEventLogHead,
  writeCodevalancheAgentDurableEventLogHeadAtomic,
} from "../../lib/agent/codevalancheAgentDurableEventLogAudit.ts"
import { readCodevalancheAgentDurableEventLogManifestAtPaths } from "../../lib/agent/codevalancheAgentDurableEventLogInitialization.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

export const SYNTHETIC_SECRETS = Object.freeze({
  jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFkYSJ9.c2lnbmF0dXJlLXZhbHVlLTEyMzQ1Njc4OTA",
  bearer: "Bearer abcdef0123456789ABCDEFghijkl",
  password: "password=hunter2-correct-horse",
  openai: "sk-proj-abcdefghij0123456789KLMNOPQRSTUV",
})

export type SyntheticRunSpec = {
  runId: string
  /** ISO time of every event of the run (its age decides eligibility). */
  at: string
  terminal?: boolean
  pendingApproval?: boolean
  pendingQuestion?: boolean
  /** Raw stdout chunks (the bulk). */
  rawChunks?: number
  chunkBytes?: number
  /** Put each synthetic secret into the raw output once. */
  secrets?: boolean
}

const TOOL = { capabilityId: "external_agent.run", providerId: "claude-cli" }

/** One run with every kind of event the compaction must classify. */
export function buildSyntheticRunEvents(spec: SyntheticRunSpec): CodevalancheAgentEvent[] {
  const { runId, at } = spec
  const toolCallId = `${runId}_tool`
  const tool = { ...TOOL, toolCallId }
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: string, payload: Record<string, unknown>) => {
    events.push({ v: 1, runId, seq: events.length + 1, ts: at, kind, payloadV: 1, payload } as unknown as CodevalancheAgentEvent)
  }
  push("run.started", {
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: `workspace_${runId}`, rootRef: "local:C:/repo" },
    permissionSnapshot: [],
  })
  push("tool.requested", { ...tool, input: { prompt: "do it" }, cancelPolicy: "boundary_only" })
  push("tool.started", { ...tool })
  const frame = (value: unknown) => JSON.stringify(value)
  // Session identity, kept.
  const init = frame({ type: "system", subtype: "init", session_id: `session-${runId}` })
  push("evidence.added", { ...tool, kind: "stream_json", content: init, line: init })
  const filler = "x".repeat(Math.max(1, (spec.chunkBytes ?? 256) - 32))
  for (let index = 0; index < (spec.rawChunks ?? 4); index += 1) {
    push("tool.stdout", { ...tool, chunk: `raw output ${index} ${filler}\n` })
    const assistant = frame({ type: "assistant", message: { content: [{ type: "text", text: `thinking ${index} ${filler}` }] } })
    push("evidence.added", { ...tool, kind: "stream_json", content: assistant, line: assistant })
  }
  if (spec.secrets) {
    push("tool.stdout", { ...tool, chunk: `token ${SYNTHETIC_SECRETS.jwt}\nAuthorization: ${SYNTHETIC_SECRETS.bearer}\n` })
    push("tool.stderr", { ...tool, chunk: `${SYNTHETIC_SECRETS.password}\n` })
    const leaked = frame({ type: "user", message: { content: [{ type: "text", text: `key ${SYNTHETIC_SECRETS.openai}` }] } })
    push("evidence.added", { ...tool, kind: "stream_json", content: leaked, line: leaked })
    push("evidence.added", { ...tool, kind: "summary", content: `Used ${SYNTHETIC_SECRETS.openai} once` })
  }
  // The answer, streamed as Codevalanche frames: kept.
  push("tool.stdout", { ...tool, chunk: `${frame({ format: "codevalanche.assistant_delta.v1", text: `Answer of ${runId}`, done: true, itemId: "item_1" })}\n` })
  // A mixed chunk: the frame stays, the raw line goes.
  push("tool.stdout", { ...tool, chunk: `raw noise\n${frame({ format: "codevalanche.agent_plan.v1", steps: ["one"] })}\n` })
  // A file the turn wrote (the proposed diff): kept, with its result.
  const write = frame({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_${runId}`, name: "Write", input: { file_path: "C:/repo/a.txt", content: "hello" } }] } })
  push("evidence.added", { ...tool, kind: "stream_json", content: write })
  const wrote = frame({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `toolu_${runId}`, content: "ok" }] } })
  push("evidence.added", { ...tool, kind: "stream_json", content: wrote })
  push("evidence.added", { ...tool, kind: "diff", content: "--- a/a.txt\n+++ b/a.txt\n@@\n+hello\n", line: "--- a/a.txt\n+++ b/a.txt\n@@\n+hello\n" })
  push("tool.stderr", { ...tool, chunk: "warning: raw stderr\n" })
  const result = frame({ type: "result", subtype: "success", result: `Answer of ${runId}` })
  push("evidence.added", { ...tool, kind: "stream_json", content: result, line: result })
  if (spec.pendingApproval) push("approval.requested", { ...tool, approvalId: `${runId}_approval`, scope: "tool_call" })
  if (spec.pendingQuestion) push("user_question.requested", { requestId: `${runId}_question`, question: "which?" })
  push("tool.exited", { ...tool, exitCode: 0 })
  push("tool.resolved", { ...tool, output: { assistantMessage: `Answer of ${runId}` } })
  if (spec.terminal !== false) push("run.finished", { summary: `Finished ${runId}` })
  return events
}

export type SyntheticJournal = { paths: CodevalancheAgentDurableEventLogPaths; eventCount: number; eventsBytes: number }

/**
 * Creates a signed journal at `rootDir` holding `events` (any iterable, consumed
 * once and streamed). Lines are signed in order and written in ~1 MiB batches.
 */
export function writeSyntheticAgentJournal(rootDir: string, events: Iterable<CodevalancheAgentEvent>): SyntheticJournal {
  initializeCodevalancheAgentDurableEventLog({ rootDir, createdAt: "2026-09-01T00:00:00.000Z" })
  const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
  const manifest = readCodevalancheAgentDurableEventLogManifestAtPaths(paths)
  const secret = readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, manifest.audit!.keyId)
  const eventsHandle = fs.openSync(paths.eventsPath, "a")
  const auditHandle = fs.openSync(paths.auditPath, "a")
  let eventsBatch: string[] = []
  let auditBatch: string[] = []
  let batchChars = 0
  let eventsBytes = 0
  let auditBytes = 0
  let previousMac: string | null = null
  let line = 0
  const flush = () => {
    if (!eventsBatch.length) return
    const eventsChunk = Buffer.from(eventsBatch.join(""), "utf8")
    const auditChunk = Buffer.from(auditBatch.join(""), "utf8")
    fs.writeSync(eventsHandle, eventsChunk)
    fs.writeSync(auditHandle, auditChunk)
    eventsBytes += eventsChunk.length
    auditBytes += auditChunk.length
    eventsBatch = []
    auditBatch = []
    batchChars = 0
  }
  try {
    for (const event of events) {
      line += 1
      const entry = buildCodevalancheAgentDurableEventAuditEntry({ paths, manifest, event, line, previousMac, secret })
      if (!entry) throw new Error("synthetic_journal_unsigned")
      previousMac = entry.mac
      const text = `${JSON.stringify(event)}\n`
      eventsBatch.push(text)
      auditBatch.push(`${JSON.stringify(entry)}\n`)
      batchChars += text.length
      if (batchChars >= 1024 * 1024) flush()
    }
    flush()
    fs.fsyncSync(eventsHandle)
    fs.fsyncSync(auditHandle)
  } finally {
    fs.closeSync(eventsHandle)
    fs.closeSync(auditHandle)
  }
  const head = buildCodevalancheAgentDurableEventLogHead({ paths, manifest, eventCount: line, lastMac: previousMac, eventsBytes, auditBytes, secret })
  const serialized = serializeCodevalancheAgentDurableEventLogHead(head)
  writeCodevalancheAgentDurableEventLogHeadAtomic(paths.headPath, serialized)
  writeCodevalancheAgentDurableEventLogHeadAtomic(paths.anchorPath, serialized)
  return { paths, eventCount: line, eventsBytes }
}

/** ISO time `days` before `nowMs`. */
export function daysAgo(nowMs: number, days: number): string {
  return new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString()
}
