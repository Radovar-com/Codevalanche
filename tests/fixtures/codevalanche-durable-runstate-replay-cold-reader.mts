/**
 * Cold, out-of-process reader for the durable agent event log.
 *
 * It exists so live-vs-replay equivalence can be asserted across a process
 * boundary: this process shares no hot append cache, no module state and no
 * file handle with the writer, so everything it prints came off disk.
 *
 * argv: <rootDir> <runId>
 * stdout: a single line of JSON -> { eventCount, kinds, state }
 */
import {
  readCodevalancheAgentDurableEvents,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { replayCodevalancheAgentRun } from "../../lib/agent/codevalancheAgentRunReplay.ts"

const rootDir = process.argv[2]
const runId = process.argv[3]
if (!rootDir || !runId) {
  process.stderr.write("usage: cold-reader <rootDir> <runId>\n")
  process.exit(2)
}

const snapshot = readCodevalancheAgentDurableEvents(rootDir, runId)
const state = replayCodevalancheAgentRun(snapshot.events)
process.stdout.write(`${JSON.stringify({
  eventCount: snapshot.events.length,
  kinds: snapshot.events.map((event) => event.kind),
  verification: snapshot.verification,
  state,
})}\n`)
