/**
 * What the engine answers to a saved session, for tests of the screen that saves it.
 * The rules are those of `RecoveryStore` (codevalanche-projects/src/recovery_snapshot.rs), proven by
 * its tests/recovery.rs, tests/recovery_api.rs and tests/session_record.rs. The reports are the
 * engine's own: session_record.rs builds each one from the same file.
 */
import fs from "node:fs"

import type { CodevalancheInterruptedRunReport } from "../../lib/codevalanche/recovery/interruptedRunReport.ts"
import { normalizeCodevalancheSessionSnapshot, type CodevalancheSessionSnapshot } from "../../lib/codevalanche/recovery/sessionSnapshotContract.ts"
import type { CodevalancheSessionSnapshotSave, CodevalancheSessionSnapshotStore, CodevalancheSessionTakeOver } from "../../lib/codevalanche/recovery/sessionSnapshotStore.ts"

/** `refuse` names the fault of a disk that takes no write; `writes` counts the saves that landed. */
export function sessionRecordAsTheEngineKeepsIt(refuse: () => string | null = () => null) {
  let stored: CodevalancheSessionSnapshot | null = null
  const record = {
    writes: 0,
    load() {
      return stored
        ? { state: "loaded" as const, source: "current" as const, snapshot: structuredClone(stored), degraded: [] }
        : { state: "empty" as const }
    },
    save(snapshot: CodevalancheSessionSnapshot, takeOver?: CodevalancheSessionTakeOver): CodevalancheSessionSnapshotSave {
      const read = normalizeCodevalancheSessionSnapshot(snapshot)
      if (!read.ok) return { state: "failed", reason: read.reason }
      if (stored) {
        const sameWriter = stored.writerId === snapshot.writerId
        const claimed = takeOver?.writerId === stored.writerId && takeOver.revision === stored.revision
        if (stored.revision >= snapshot.revision || !(sameWriter || claimed)) {
          return sameWriter
            ? { state: "stale", stored: structuredClone(stored) }
            : { state: "conflict", stored: structuredClone(stored), earlierRun: false }
        }
      }
      const fault = refuse()
      if (fault) return { state: "failed", reason: fault }
      stored = structuredClone(read.snapshot)
      record.writes += 1
      return { state: "saved", revision: snapshot.revision, savedAt: snapshot.savedAt }
    },
    clear() { stored = null },
    paths: { directory: "", current: "", previous: "", lock: "" },
  }
  return record satisfies CodevalancheSessionSnapshotStore
}

/** The report the engine gives for one recorded run, by the name of the case. */
export function engineReport(name: string): CodevalancheInterruptedRunReport {
  const cases = JSON.parse(fs.readFileSync(new URL("../fixtures/contracts/interrupted-run-reports.json", import.meta.url), "utf8")) as { name: string; report: CodevalancheInterruptedRunReport }[]
  const found = cases.find((entry) => entry.name === name)
  if (!found) throw new Error(`no recorded report: ${name}`)
  return found.report
}
