// Another process holding a journal's `events.append.lock` for a while, the way
// the journal worker does while it walks or compacts the journal: it takes the
// lock through the product's own acquisition, says "held", keeps it for the
// given milliseconds, releases it and says "released".
//
// argv: <lockPath> <holdMs>
import { acquireCodevalancheFileLock } from "../../lib/agent/codevalancheFileLock.ts"

const [lockPath, holdText] = process.argv.slice(2)
const holdMs = Number(holdText)
if (!lockPath || !Number.isFinite(holdMs) || holdMs < 0) throw new Error("codevalanche_append_lock_holder_input_missing")

const release = acquireCodevalancheFileLock({ lockPath, onHeld: "codevalanche_agent_event_log_append_lock_held", timeoutMs: 10_000 })
process.stdout.write("held\n")
setTimeout(() => {
  release()
  process.stdout.write("released\n", () => process.exit(0))
}, holdMs)
