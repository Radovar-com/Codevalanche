// A journal worker killed in the middle of an archive compaction (A, owner 12 Oct 2026).
// The kill is SIGKILL at the named step: no `finally`, no `exit` handler runs, every
// lock file stays behind with this dead PID, and every file is left exactly as the
// compaction had written it at that instant.
import { runCodevalancheAgentJournalCompaction } from "../../lib/agent/codevalancheAgentDurableEventLogCompaction.ts"

const rootDir = String(process.env.CODEVALANCHE_COMPACTION_CRASH_ROOT || "")
const killAt = String(process.env.CODEVALANCHE_COMPACTION_CRASH_STEP || "")
const nowMs = Number(process.env.CODEVALANCHE_COMPACTION_CRASH_NOW || "0")
if (!rootDir || !killAt || !nowMs) throw new Error("codevalanche_compaction_crash_fixture_input_missing")

const result = runCodevalancheAgentJournalCompaction({
  rootDir,
  nowMs,
  force: true,
  readFreeBytes: () => 1024 ** 4,
  fault: (step) => {
    if (step === killAt) process.kill(process.pid, "SIGKILL")
  },
})
process.stdout.write(`completed without reaching ${killAt}: ${result.outcome}\n`)
