import { resolveCodevalancheAgentDurableEventLogPaths } from "../agent/codevalancheAgentDurableEventLog.ts"
import { initializeCodevalancheAgentDurableEventLogAtPathsWithVerification } from "../agent/codevalancheAgentDurableEventLogInitialization.ts"
import { runCodevalancheAgentJournalCompaction } from "../agent/codevalancheAgentDurableEventLogCompaction.ts"
import { retireCodevalancheAgentJournalCompactionBackups } from "../agent/codevalancheAgentDurableEventLogCompactionRecovery.ts"
import os from "node:os"
import { serveCodevalancheAgentDurableWriter } from "../agent/codevalancheAgentDurableWriterHost.ts"
import {
  installCodevalancheAgentDurableEventLogIssueSink,
  type CodevalancheAgentDurableEventLogIssue,
} from "../agent/codevalancheAgentDurableEventLogDiagnostics.ts"

// One request through an owned pipe. A distinct process owns the PID-based
// journal locks; it never runs agents or creates another journal authority.
function runPreparation(): void {
let input = ""
let finished = false
// #93: a refused checkpoint is reported, never silent -- but stdout here is the
// verdict channel, so the reports travel inside it and the parent logs them.
const issues: CodevalancheAgentDurableEventLogIssue[] = []
installCodevalancheAgentDurableEventLogIssueSink((issue) => {
  if (issues.length < 8) issues.push({ code: issue.code, reason: issue.reason.slice(0, 120), ...(issue.bytes === undefined ? {} : { bytes: issue.bytes }), ...(issue.fallback ? { fallback: issue.fallback } : {}) })
})
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk: string) => {
  input += chunk
  if (Buffer.byteLength(input) > 32 * 1024) finish({ok:false,error:"journal_preparation_input_invalid"},1)
})
process.stdin.on("end", () => {
  if (finished) return
  let request: { rootDir?: unknown; auditKeyPath?: unknown; mode?: unknown }
  try { request = JSON.parse(input) } catch { finish({ok:false,error:"journal_preparation_input_invalid"},1); return }
  if (typeof request.rootDir !== "string" || (request.auditKeyPath !== undefined && typeof request.auditKeyPath !== "string")
    || (request.mode !== undefined && request.mode !== "compact")) {
    finish({ok:false,error:"journal_preparation_input_invalid"},1)
    return
  }
  if (request.mode === "compact") {
    // A (owner, 12 Oct 2026): the archive compaction. Below normal priority: it
    // streams the journal a few times and must never compete with the app.
    try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* best effort */ }
    try {
      const result = runCodevalancheAgentJournalCompaction({
        rootDir: request.rootDir,
        ...(typeof request.auditKeyPath === "string" ? { auditKeyPath: request.auditKeyPath } : {}),
      })
      finish({ok:true,mode:"compact",compaction:result,...(issues.length ? {issues} : {})},0)
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 160) : "unknown"
      finish({ok:false,error:"journal_compaction_failed",reason,...(issues.length ? {issues} : {})},1)
    }
    return
  }
  try {
    const opened = initializeCodevalancheAgentDurableEventLogAtPathsWithVerification(
      resolveCodevalancheAgentDurableEventLogPaths(request.rootDir),
      { createdAt: new Date().toISOString(), auditKeyPath: request.auditKeyPath },
    )
    // #182: a compaction killed between its swap and its own cleanup left a
    // committed backup nothing references; it goes once the journal opened clean.
    if (opened.verification?.state === "clean") {
      try { retireCodevalancheAgentJournalCompactionBackups({ rootDir: request.rootDir }) } catch { /* the next start or pass tries again */ }
    }
    finish({ok:true,source:opened.readSource ?? "new-or-legacy",durationMs:opened.durationMs ?? 0,eventCount:opened.verification?.eventCount ?? null,...(issues.length ? {issues} : {})},0)
  } catch {
    finish({ok:false,error:"journal_preparation_open_failed",...(issues.length ? {issues} : {})},1)
  }
})

function finish(message: unknown, exitCode: number): void {
  if (finished) return
  finished = true
  process.stdin.pause()
  process.stdout.write(`${JSON.stringify(message)}\n`, () => process.exit(exitCode))
}
}

if (process.argv[2] === "--durable-writer") serveCodevalancheAgentDurableWriter()
else runPreparation()
