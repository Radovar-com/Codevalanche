import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const probePath = path.join(
  repoRoot,
  "tests",
  "_helpers",
  "conversationTurnLedgerLeaseProbe.mjs",
)

function attemptAgainstHeldLock(code: string): number {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", probePath],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        CODEVALANCHE_LEASE_STAT_FAILURE: code,
      },
      encoding: "utf8",
    },
  )
  assert.equal(result.status, 0, result.stderr)
  return Number(result.stdout)
}

test("an unobservable lock age is an unknown owner, and stays fail-closed", () => {
  assert.equal(
    attemptAgainstHeldLock("EACCES"),
    1,
    "EACCES on the freshness stat must not spend a recovery retry",
  )
})

test("EIO is treated the same — any unobservable age is unknown, not absent", () => {
  assert.equal(
    attemptAgainstHeldLock("EIO"),
    1,
    "EIO must not be read as a vanished lock",
  )
})

test("a lock proven ABSENT still gets its recovery retry — the fix must not fail closed on everything", () => {
  assert.equal(
    attemptAgainstHeldLock("ENOENT"),
    2,
    "ENOENT means the lock vanished between read and stat and may retry",
  )
})
