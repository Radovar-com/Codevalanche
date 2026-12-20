import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export const DEFAULT_THRESHOLDS = Object.freeze({
  maxCoordinatorWakes: 12,
  maxHandoffContextChars: 14_000,
  maxSendOverheadMs: 1_500,
  maxHiInputTokens: 25_000,
  maxLocalClientTimeoutMs: 180_000,
})

function findFiles(root, predicate, maxDepth = 6, depth = 0, out = []) {
  if (!existsSync(root) || depth > maxDepth) return out
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "target") continue
      findFiles(full, predicate, maxDepth, depth + 1, out)
    } else if (entry.isFile() && predicate(entry.name, full)) {
      out.push(full)
    }
  }
  return out
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name)
  return Boolean(row)
}

export function auditMissionsDatabase(dbPath, thresholds = DEFAULT_THRESHOLDS) {
  const findings = []
  const metrics = {
    dbPath,
    wakeBatchesTotal: 0,
    deliveredBatches: 0,
    duplicateEventDeliveries: [],
    wakesByWorkspace: {},
    unresolvedOwnerCards: 0,
  }
  if (!existsSync(dbPath)) {
    return { skipped: true, reason: "db_not_found", findings, metrics }
  }

  let db
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    if (tableExists(db, "missions_wake_batches")) {
      const rows = db
        .prepare("SELECT batch_id, workspace_id, state, event_ids, run_id FROM missions_wake_batches")
        .all()
      metrics.wakeBatchesTotal = rows.length
      const deliveredByEvent = new Map()

      for (const row of rows) {
        const ws = String(row.workspace_id ?? "unknown")
        metrics.wakesByWorkspace[ws] = (metrics.wakesByWorkspace[ws] ?? 0) + 1
        if (row.state === "delivered" || row.state === "started") {
          metrics.deliveredBatches += 1
          let eventIds = []
          try {
            const parsed = JSON.parse(String(row.event_ids ?? "[]"))
            if (Array.isArray(parsed)) eventIds = parsed
          } catch {
            eventIds = []
          }
          const runId = row.run_id ? String(row.run_id) : null
          for (const ev of eventIds) {
            const key = `${ws}:${ev}`
            const seen = deliveredByEvent.get(key) ?? new Set()
            if (runId) seen.add(runId)
            else seen.add(`batch:${row.batch_id}`)
            deliveredByEvent.set(key, seen)
          }
        }
      }

      for (const [eventKey, runs] of deliveredByEvent.entries()) {
        if (runs.size > 1) {
          metrics.duplicateEventDeliveries.push({ eventKey, runIds: [...runs] })
          findings.push({
            code: "duplicate_wake_delivery",
            severity: "fail",
            message: `Coordinator event ${eventKey} produced ${runs.size} distinct wake runs (${[...runs].join(", ")})`,
          })
        }
      }

      for (const [ws, count] of Object.entries(metrics.wakesByWorkspace)) {
        if (count > thresholds.maxCoordinatorWakes) {
          findings.push({
            code: "coordinator_wake_storm",
            severity: "fail",
            message: `Workspace ${ws} triggered ${count} coordinator wake batches (limit: ${thresholds.maxCoordinatorWakes})`,
          })
        }
      }
    }

    if (tableExists(db, "missions_owner_cards")) {
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM missions_owner_cards WHERE resolved = 0")
        .get()
      metrics.unresolvedOwnerCards = Number(row?.count ?? 0)
      if (metrics.unresolvedOwnerCards > 0) {
        findings.push({
          code: "unresolved_owner_cards",
          severity: "warn",
          message: `${metrics.unresolvedOwnerCards} unresolved coordinator owner card(s) present`,
        })
      }
    }
  } finally {
    db?.close()
  }

  return { skipped: false, findings, metrics }
}

export function auditRunJournals(journalRoot, thresholds = DEFAULT_THRESHOLDS) {
  const findings = []
  const metrics = {
    journalRoot,
    runsScanned: 0,
    recapModelRuns: 0,
    claudeAuthFailures: 0,
    oversizedEventErrors: 0,
    oversizedHandoffs: [],
    sendOverheadsMs: [],
    hiTokenViolations: [],
  }
  if (!existsSync(journalRoot)) {
    return { skipped: true, reason: "journal_root_not_found", findings, metrics }
  }

  const files = findFiles(journalRoot, (name) => name === "events.jsonl")
  for (const file of files) {
    let raw
    try {
      const st = statSync(file)
      if (st.size > 50 * 1024 * 1024) continue
      raw = readFileSync(file, "utf8")
    } catch {
      continue
    }
    metrics.runsScanned += 1
    let runCreatedMs = null
    let firstRequestedMs = null
    let promptText = ""
    let runInputTokens = 0

    for (const line of raw.split(/\r?\n/u)) {
      if (!line.trim()) continue
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      const kind = String(ev.kind ?? "")
      const tsMs = ev.ts ? Date.parse(ev.ts) : Number.NaN
      const payload = ev.payload ?? {}

      if (kind === "run.created") {
        if (Number.isFinite(tsMs)) runCreatedMs = tsMs
        if (typeof payload.prompt === "string") promptText = payload.prompt
        const metaKind = String(payload.purpose ?? payload.kind ?? payload.source ?? "")
        if (metaKind.toLowerCase().includes("recap")) {
          metrics.recapModelRuns += 1
          findings.push({
            code: "recap_model_call_detected",
            severity: "fail",
            message: `Run journal ${path.basename(path.dirname(file))} spawned a model recap run`,
          })
        }
      }

      if (kind === "tool.requested") {
        if (firstRequestedMs === null && Number.isFinite(tsMs)) firstRequestedMs = tsMs
        const inputPrompt =
          typeof payload.input?.prompt === "string"
            ? payload.input.prompt
            : typeof payload.prompt === "string"
              ? payload.prompt
              : ""
        const openIdx = inputPrompt.indexOf("[Earlier conversation history]")
        const closeIdx = inputPrompt.indexOf("[End of earlier conversation history]")
        if (openIdx !== -1 && closeIdx > openIdx) {
          const handoffLen = closeIdx - openIdx + "[End of earlier conversation history]".length
          if (handoffLen > thresholds.maxHandoffContextChars) {
            metrics.oversizedHandoffs.push({ run: path.basename(path.dirname(file)), chars: handoffLen })
            findings.push({
              code: "handoff_context_too_large",
              severity: "fail",
              message: `Model handoff context in ${path.basename(path.dirname(file))} is ${handoffLen} chars (limit: ${thresholds.maxHandoffContextChars})`,
            })
          }
        }
      }

      const serialized = JSON.stringify(payload)
      if (serialized.includes("claude_cli_not_signed_in")) {
        metrics.claudeAuthFailures += 1
        findings.push({
          code: "claude_auth_race_failure",
          severity: "fail",
          message: `claude_cli_not_signed_in observed in ${path.basename(path.dirname(file))}`,
        })
      }
      if (serialized.includes("durable_writer_event_too_large") || serialized.includes("sse_frame_too_large")) {
        metrics.oversizedEventErrors += 1
        findings.push({
          code: "oversized_event_error",
          severity: "fail",
          message: `Oversized event/SSE error observed in ${path.basename(path.dirname(file))}`,
        })
      }

      const usage = payload.usage ?? payload.output?.usage ?? null
      if (usage && typeof usage === "object") {
        const inputTok = Number(usage.input_tokens ?? usage.inputTokens ?? 0)
        if (Number.isFinite(inputTok) && inputTok > 0) runInputTokens += inputTok
      }
    }

    if (runCreatedMs !== null && firstRequestedMs !== null && firstRequestedMs >= runCreatedMs) {
      const overhead = firstRequestedMs - runCreatedMs
      metrics.sendOverheadsMs.push(overhead)
      if (overhead > thresholds.maxSendOverheadMs) {
        findings.push({
          code: "send_overhead_exceeded",
          severity: "warn",
          message: `Run ${path.basename(path.dirname(file))} pre-dispatch overhead was ${overhead} ms (target <= ${thresholds.maxSendOverheadMs} ms)`,
        })
      }
    }

    if (promptText.trim().toLowerCase() === "hi" && runInputTokens > thresholds.maxHiInputTokens) {
      metrics.hiTokenViolations.push({ run: path.basename(path.dirname(file)), inputTokens: runInputTokens })
      findings.push({
        code: "hi_token_budget_exceeded",
        severity: "fail",
        message: `"hi" run ${path.basename(path.dirname(file))} consumed ${runInputTokens} input tokens (limit: ${thresholds.maxHiInputTokens})`,
      })
    }
  }

  return { skipped: false, findings, metrics }
}

export function auditLocalEngineFacade(facadeLogPath, thresholds = DEFAULT_THRESHOLDS) {
  const findings = []
  const metrics = {
    facadeLogPath,
    completedRequests: 0,
    clientTimeouts: [],
    maxElapsedMs: 0,
  }
  if (!existsSync(facadeLogPath)) {
    return { skipped: true, reason: "facade_log_not_found", findings, metrics }
  }
  let raw
  try {
    const st = statSync(facadeLogPath)
    if (st.size > 50 * 1024 * 1024) {
      return { skipped: true, reason: "facade_log_too_large", findings, metrics }
    }
    raw = readFileSync(facadeLogPath, "utf8")
  } catch {
    return { skipped: true, reason: "facade_log_unreadable", findings, metrics }
  }

  const limitMs = thresholds.maxLocalClientTimeoutMs ?? DEFAULT_THRESHOLDS.maxLocalClientTimeoutMs
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) continue
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev.phase !== "response.completed") continue
    metrics.completedRequests += 1
    const elapsedMs = Number(ev.elapsedMs ?? 0)
    if (Number.isFinite(elapsedMs) && elapsedMs > metrics.maxElapsedMs) {
      metrics.maxElapsedMs = elapsedMs
    }
    if (ev.closedBy === "client" && Number.isFinite(elapsedMs) && elapsedMs >= limitMs) {
      const entry = {
        requestId: String(ev.requestId ?? "unknown"),
        model: String(ev.model ?? "unknown"),
        elapsedMs,
        completionTokens: Number(ev.completionTokens ?? 0),
        promptTokens: Number(ev.promptTokens ?? 0),
      }
      metrics.clientTimeouts.push(entry)
      findings.push({
        code: "local_engine_client_timeout",
        severity: "fail",
        message: `Local engine request ${entry.requestId} (${entry.model}) timed out client-side after ${elapsedMs} ms (limit: ${limitMs} ms, completionTokens=${entry.completionTokens})`,
      })
    }
  }

  return { skipped: false, findings, metrics }
}

export function auditProfile(profileDir, thresholds = DEFAULT_THRESHOLDS) {
  const dbCandidates = findFiles(profileDir, (name) => name.endsWith(".sqlite") || name.endsWith(".db"), 3)
  const dbResults = dbCandidates.map((dbPath) => auditMissionsDatabase(dbPath, thresholds))
  const journalRoot = existsSync(path.join(profileDir, "agent"))
    ? path.join(profileDir, "agent")
    : existsSync(path.join(profileDir, "agent-events"))
      ? path.join(profileDir, "agent-events")
      : profileDir
  const journalResult = auditRunJournals(journalRoot, thresholds)
  const facadeResult = auditLocalEngineFacade(
    path.join(profileDir, "logs", "engine-control-facade.jsonl"),
    thresholds,
  )

  const findings = [
    ...dbResults.flatMap((r) => r.findings),
    ...journalResult.findings,
    ...facadeResult.findings,
  ]
  const passed = findings.every((f) => f.severity !== "fail")
  return {
    passed,
    profileDir,
    databases: dbResults,
    journals: journalResult,
    localEngineFacade: facadeResult,
    findings,
  }
}
