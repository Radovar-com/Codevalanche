import { createJsonlCodevalancheAgentEventStore } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { buildSyntheticRunEvents } from "../_helpers/codevalancheSyntheticAgentJournal.mts"
const [rootDir, runId] = process.argv.slice(2)
if (!rootDir || !runId) throw new Error("fixture arguments missing")
const store = createJsonlCodevalancheAgentEventStore({ rootDir, leaseOwnerId: runId, createdAt: "2026-10-18T08:00:00.000Z" })
const began = performance.now()
const events = buildSyntheticRunEvents({ runId, at: "2026-10-18T08:00:00.000Z", rawChunks: 40, chunkBytes: 1024 })
for (const event of events) store.append(event)
console.log(JSON.stringify({ runId, events: events.length, ms: Math.round(performance.now() - began) }))
