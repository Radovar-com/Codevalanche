/**
 * Forced crash and kill/restart, with real processes and a real SIGKILL.
 *
 * An in-process test can only simulate a crash, and a simulation of a crash
 * proves the simulation. These tests kill an actual writer mid-write with a
 * signal no handler can catch, then reopen the store from a fresh process --
 * which is what a user restarting Codevalanche after a hard crash actually does.
 *
 * The writer drives the production autosave coordinator, so what survives the
 * kill is the real write path and not a test-only approximation of it.
 */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import { createCodevalancheSessionAutosaveCoordinator } from "../lib/codevalanche/recovery/sessionAutosaveCoordinator.ts"
import { createCodevalancheSessionSnapshotStore } from "../lib/codevalanche/recovery/sessionSnapshotStore.ts"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WRITER = path.join(HERE, "fixtures", "codevalanche-recovery-crash-writer.mts")
const STORE_MODULE = pathToFileURL(
  path.join(HERE, "..", "lib", "codevalanche", "recovery", "sessionSnapshotStore.ts"),
).href

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codevalanche-recovery-${label}-`))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type Writer = {
  readonly child: ReturnType<typeof spawn>
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  stderr: string
}

function spawnWriter(input: {
  rootDir: string
  writerId: string
  readyFile: string
  bodyPrefix?: string
  takeOver?: boolean
}): Writer {
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      WRITER,
      input.rootDir,
      input.writerId,
      input.readyFile,
      input.bodyPrefix ?? "typed",
      ...(input.takeOver ? ["take-over"] : []),
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  const writer: Writer = {
    child,
    // Settled once, at the single real exit. Awaiting a second `exit` event
    // that already fired is how the first version of this test hung forever.
    exited: new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }))
    }),
    stderr: "",
  }
  child.stderr?.on("data", (chunk) => {
    writer.stderr += String(chunk)
  })
  return writer
}

async function waitForReady(writer: Writer, readyFile: string, timeoutMs = 40_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let exitedEarly: { code: number | null; signal: NodeJS.Signals | null } | null = null
  void writer.exited.then((outcome) => {
    exitedEarly = outcome
  })
  while (Date.now() < deadline) {
    if (fs.existsSync(readyFile)) return
    if (exitedEarly) {
      throw new Error(`writer exited before becoming ready: ${JSON.stringify(exitedEarly)} ${writer.stderr}`)
    }
    await sleep(20)
  }
  throw new Error(`writer never became ready within ${timeoutMs}ms: ${writer.stderr}`)
}

async function kill(writer: Writer): Promise<void> {
  writer.child.kill("SIGKILL")
  await writer.exited
}

function loadFrom(rootDir: string) {
  return createCodevalancheSessionSnapshotStore({ rootDir }).load()
}

function assertUsableSession(loaded: ReturnType<typeof loadFrom>, label: string) {
  assert.ok(
    loaded.state === "loaded" || loaded.state === "recovered",
    `${label}: expected a usable session, got ${loaded.state}${
      loaded.state === "corrupt" ? ` (${loaded.reason} / ${loaded.previousReason})` : ""
    }`,
  )
  return loaded
}

test("a writer SIGKILLed mid-save leaves a session that still loads", async () => {
  const rootDir = tempRoot("sigkill")
  const readyFile = path.join(rootDir, "ready")
  const writer = spawnWriter({ rootDir, writerId: "crashing-window", readyFile })
  try {
    await waitForReady(writer, readyFile)
    // Well into the write loop, so the kill lands inside a save rather than
    // politely between two of them.
    await sleep(400)
  } finally {
    await kill(writer)
  }

  // A fresh store instance, exactly as a relaunched app would open it.
  const loaded = assertUsableSession(loadFrom(rootDir), "after SIGKILL")
  assert.equal(loaded.snapshot.project?.workspaceId, "ws_crash")
  assert.equal(loaded.snapshot.conversationId, "conv_crash")
  // The draft body is present and belongs to the revision the record claims --
  // never a blend of two generations.
  assert.equal(loaded.snapshot.draft?.body, `typed ${loaded.snapshot.revision}`)
})

test("repeated kills at different moments never produce an unloadable session", async () => {
  // Different settle times land the kill at different points of the write
  // protocol: before the temp file, between fsync and rename, after the rotate.
  for (const settleMs of [0, 15, 60, 150, 320]) {
    const rootDir = tempRoot(`sigkill-${settleMs}`)
    const readyFile = path.join(rootDir, "ready")
    const writer = spawnWriter({ rootDir, writerId: "crashing-window", readyFile })
    try {
      await waitForReady(writer, readyFile)
      await sleep(settleMs)
    } finally {
      await kill(writer)
    }

    const loaded = assertUsableSession(loadFrom(rootDir), `settleMs=${settleMs}`)
    assert.equal(loaded.snapshot.draft?.body, `typed ${loaded.snapshot.revision}`)
  }
})

test("the draft written before a crash survives into a genuinely separate process", async () => {
  const rootDir = tempRoot("draft-survives")
  const readyFile = path.join(rootDir, "ready")
  const writer = spawnWriter({ rootDir, writerId: "crashing-window", readyFile, bodyPrefix: "unsent" })
  try {
    await waitForReady(writer, readyFile)
  } finally {
    await kill(writer)
  }

  // Read it back out of another process, so nothing in this process's memory
  // can be mistaken for durability.
  const probe = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `import { createCodevalancheSessionSnapshotStore } from ${JSON.stringify(STORE_MODULE)};
       process.stdout.write(JSON.stringify(
         createCodevalancheSessionSnapshotStore({ rootDir: ${JSON.stringify(rootDir)} }).load(),
       ));`,
    ],
    { encoding: "utf8" },
  )
  assert.equal(probe.status, 0, probe.stderr)
  const loaded = JSON.parse(probe.stdout)
  assert.ok(loaded.state === "loaded" || loaded.state === "recovered", `got ${loaded.state}`)
  assert.match(loaded.snapshot.draft.body, /^unsent \d+$/u)
})

test("a relaunched writer advances past what survived instead of rewinding the session", async () => {
  const rootDir = tempRoot("restart")
  const firstReady = path.join(rootDir, "ready-1")
  const first = spawnWriter({ rootDir, writerId: "window-a", readyFile: firstReady })
  try {
    await waitForReady(first, firstReady)
    await sleep(250)
  } finally {
    await kill(first)
  }

  const survived = assertUsableSession(loadFrom(rootDir), "after crash")
  const survivingRevision = survived.snapshot.revision
  assert.ok(survivingRevision >= 1)

  // A fresh process for the same window: its counter starts from nothing, and
  // its very first save would collide at revision 1. The coordinator must adopt
  // what survived rather than let a restart overwrite newer work with older.
  const secondReady = path.join(rootDir, "ready-2")
  const second = spawnWriter({
    rootDir,
    writerId: "window-a",
    readyFile: secondReady,
    bodyPrefix: "after-restart",
  })
  try {
    await waitForReady(second, secondReady)
    await sleep(150)
  } finally {
    await kill(second)
  }

  const afterRestart = assertUsableSession(loadFrom(rootDir), "after restart")
  assert.ok(
    afterRestart.snapshot.revision > survivingRevision,
    `restart must advance past ${survivingRevision}, saw ${afterRestart.snapshot.revision}`,
  )
  assert.match(afterRestart.snapshot.draft?.body ?? "", /^after-restart \d+$/u)
})

test("a second window is refused the record until it deliberately takes over", async () => {
  const rootDir = tempRoot("conflict-refused")
  const readyA = path.join(rootDir, "ready-a")
  const a = spawnWriter({ rootDir, writerId: "window-a", readyFile: readyA, bodyPrefix: "from-a" })
  await waitForReady(a, readyA)
  await sleep(120)
  await kill(a)

  const ownedByA = assertUsableSession(loadFrom(rootDir), "owned by A")
  assert.equal(ownedByA.snapshot.writerId, "window-a")

  // window-b starts from a fresh counter and must not be able to overwrite A.
  const readyB = path.join(rootDir, "ready-b")
  const b = spawnWriter({ rootDir, writerId: "window-b", readyFile: readyB, bodyPrefix: "from-b" })
  const outcome = await b.exited
  assert.equal(outcome.code, 2, `window-b should refuse to overwrite, stderr: ${b.stderr}`)
  assert.match(b.stderr, /"event":"first_save_not_saved"/u)
  assert.match(b.stderr, /"state":"conflict"/u)
  assert.equal(fs.existsSync(readyB), false)

  // A's session is untouched by the refused write.
  const stillA = assertUsableSession(loadFrom(rootDir), "still A")
  assert.equal(stillA.snapshot.writerId, "window-a")
  assert.match(stillA.snapshot.draft?.body ?? "", /^from-a \d+$/u)
})

test("two live writers racing the same record leave exactly one internally consistent session", async () => {
  const rootDir = tempRoot("race")
  const readyA = path.join(rootDir, "ready-a")
  const readyB = path.join(rootDir, "ready-b")
  const a = spawnWriter({ rootDir, writerId: "window-a", readyFile: readyA, bodyPrefix: "from-a", takeOver: true })
  await waitForReady(a, readyA)
  const b = spawnWriter({ rootDir, writerId: "window-b", readyFile: readyB, bodyPrefix: "from-b", takeOver: true })
  try {
    await waitForReady(b, readyB)
    await sleep(300)
  } finally {
    await kill(a)
    await kill(b)
  }

  const loaded = assertUsableSession(loadFrom(rootDir), "after race")
  // Whichever writer won the last write, the record is internally consistent:
  // the draft body belongs to the writer and revision the record claims.
  const { writerId, draft } = loaded.snapshot
  assert.ok(writerId === "window-a" || writerId === "window-b", `unexpected writer ${writerId}`)
  const expectedPrefix = writerId === "window-a" ? "from-a" : "from-b"
  assert.match(draft?.body ?? "", new RegExp(`^${expectedPrefix} \\d+$`, "u"))
})

test("a session written by a live coordinator is readable while that coordinator is still running", async () => {
  // Autosave must not hold the record hostage between writes: a reader opening
  // the file mid-session sees the last completed save, not a lock error.
  const rootDir = tempRoot("live-read")
  const coordinator = createCodevalancheSessionAutosaveCoordinator({
    store: createCodevalancheSessionSnapshotStore({ rootDir }),
    writerId: "window-live",
    nowMs: () => Date.now(),
  })
  coordinator.markDirty({
    project: { workspaceId: "ws_live", workspaceRoot: rootDir, label: "Live" },
    conversationId: "conv_live",
    draft: {
      draftId: "ccd_live",
      body: "still typing",
      updatedAt: new Date().toISOString(),
      modelId: "m",
      mode: "chat",
      attachmentIds: [],
      references: [],
    },
    run: null,
  })
  assert.equal(coordinator.flush().state, "saved")

  const probe = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `import { createCodevalancheSessionSnapshotStore } from ${JSON.stringify(STORE_MODULE)};
       process.stdout.write(JSON.stringify(
         createCodevalancheSessionSnapshotStore({ rootDir: ${JSON.stringify(rootDir)} }).load(),
       ));`,
    ],
    { encoding: "utf8" },
  )
  assert.equal(probe.status, 0, probe.stderr)
  assert.equal(JSON.parse(probe.stdout).snapshot.draft.body, "still typing")
})
