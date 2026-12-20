/**
 * A real writer process for the forced-crash tests. It drives the production
 * autosave coordinator -- not an imitation of it -- and is killed from outside
 * with SIGKILL, which no handler can intercept. The point is that durability
 * comes from the write protocol itself and not from a graceful shutdown path
 * that a crash skips.
 *
 * argv: <rootDir> <writerId> <readyFilePath> <bodyPrefix> [take-over]
 */
import fs from "node:fs"

import { createCodevalancheSessionAutosaveCoordinator } from "../../lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"
import { createCodevalancheSessionSnapshotStore } from "../../lib/codevalanche/recovery/sessionSnapshotStore.ts"

const [rootDir, writerId, readyFilePath, bodyPrefix = "typed", takeOverFlag] = process.argv.slice(2)
const takeOverOnConflict = takeOverFlag === "take-over"

const store = createCodevalancheSessionSnapshotStore({ rootDir })
const coordinator = createCodevalancheSessionAutosaveCoordinator({
  store,
  writerId,
  nowMs: () => Date.now(),
})

let counter = 0

function saveOnce() {
  counter += 1
  coordinator.markDirty({
    project: { workspaceId: "ws_crash", workspaceRoot: rootDir, label: "Crash" },
    conversationId: "conv_crash",
    draft: {
      draftId: "ccd_crash",
      body: `${bodyPrefix} ${counter}`,
      updatedAt: new Date().toISOString(),
      modelId: "model-x",
      mode: "chat",
      attachmentIds: [],
      references: [],
    },
    run: { runId: "run_crash", observedStatus: "running", correlationId: null, workspaceRoot: rootDir },
  })
  let result = coordinator.flush()
  if (result.state === "conflict" && takeOverOnConflict) result = coordinator.takeOverConflict()
  return result
}

// One confirmed save before announcing readiness, so the killer cannot win a
// race against an empty store and call the resulting "empty" a pass.
let first = saveOnce()
// SIGKILL can land between exclusive lock creation and its owner-token write.
// The production lock conservatively gives an empty, unknown-owner lock 30s
// before recovering it. Keep the same pending save through that grace period;
// never bypass the lock or retry an ownership conflict as an implicit takeover.
const startupDeadline = Date.now() + 35_000
while (first.state === "failed"
  && first.reason.startsWith("codevalanche_session_snapshot_lock_held:")
  && Date.now() < startupDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 20))
  first = coordinator.flush()
  if (first.state === "conflict" && takeOverOnConflict) first = coordinator.takeOverConflict()
}
if (first.state !== "saved") {
  process.stderr.write(`${JSON.stringify({
    event: "first_save_not_saved",
    result: first,
    coordinator: coordinator.status(),
    stored: store.load(),
    lockExists: fs.existsSync(store.paths.lock),
  })}\n`)
  process.exit(2)
}
fs.writeFileSync(readyFilePath, "ready", "utf8")

// Then keep racing real writes until killed. Yield after each completed atomic
// transaction: holding the process on a zero-yield loop lets one writer
// immediately reacquire the file lock forever, which tests scheduler starvation
// instead of two live windows contending and deliberately taking over.
function hammer(): void {
  saveOnce()
  setImmediate(hammer)
}
hammer()
