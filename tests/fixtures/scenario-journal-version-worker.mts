import "../scenarios/_scenarioEnv.mts"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const [sourceRoot, rootDir, action, eventFile] = process.argv.slice(2) as [string, string, string, string]
const sourcePath = path.join(sourceRoot, "lib/agent/codevalancheAgentDurableEventLog.ts")
const sourceSha256 = createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex")
const journal = await import(pathToFileURL(sourcePath).href) as typeof import("../../lib/agent/codevalancheAgentDurableEventLog.ts")
try {
  const runtime = journal.createJsonlCodevalancheAgentEventStoreRuntime({ rootDir, createdAt: "2026-10-09T12:00:00.000Z" })
  if (action === "append") {
    const events = JSON.parse(fs.readFileSync(eventFile, "utf8")) as import("../../lib/agent/codevalancheAgentPlatformKernel.ts").CodevalancheAgentEvent[]
    for (const event of events) runtime.store.append(event)
  }
  const snapshot = journal.readCodevalancheAgentDurableEventLogSnapshot(rootDir)
  const full = journal.verifyCodevalancheAgentDurableEventLogAudit(rootDir)
  assert.equal(snapshot.verification.verified, full.verified)
  if (full.verified) assert.equal(full.state, "clean")
  console.log(JSON.stringify({ ok: true, sourceSha256, schemaVersion: journal.readCodevalancheAgentDurableEventLogManifest(rootDir).schemaVersion,
    initialization: runtime.initialization.source, verification: snapshot.verification, commit: snapshot.commit,
    events: snapshot.events }))
} catch (error) {
  console.log(JSON.stringify({ ok: false, sourceSha256, error: error instanceof Error ? error.message : String(error) }))
}
