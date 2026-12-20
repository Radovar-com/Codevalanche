/**
 * The adapters that turn real machine state into the report's inputs.
 *
 * The one thing these must never do is turn a failure into a benign-looking
 * answer. A git command that fails is "we could not read your changes", not
 * "no files changed". A lease we could not parse is "unknown", not "the worker
 * is gone". Each of those substitutions would put a false reassurance in front
 * of a user who is deciding whether to let an agent continue.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  isCodevalancheAgentRunWorkerLeaseActive,
  readCodevalancheAgentRunWorkerLeaseLiveness,
  resolveCodevalancheAgentRunWorkerLeasePath,
} from "../../lib/agent/codevalancheAgentRunWorkerLease.ts"
import {
  probeCodevalancheRecoveryRunLiveness,
  readCodevalancheRecoveryChangedFiles,
  resolveCodevalancheRecoveryPaths,
} from "../../lib/codevalanche/recovery/sessionRecoveryRuntime.ts"

function tempRoot(label: string): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `codevalanche-recovery-rt-${label}-`))
}

// --------------------------------------------------------------------------
// Paths
// --------------------------------------------------------------------------

test("recovery state lives beside the other durable desktop state", () => {
  const paths = resolveCodevalancheRecoveryPaths({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/data/codevalanche" })
  assert.equal(paths.recoveryRoot, path.join("/data/codevalanche", "session-recovery"))
  assert.equal(paths.configured, true)
})

test("an unconfigured user data dir is reported, not guessed at", () => {
  for (const env of [{}, { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "   " }, { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "relative/path" }]) {
    const paths = resolveCodevalancheRecoveryPaths(env)
    assert.equal(paths.configured, false, `expected unconfigured for ${JSON.stringify(env)}`)
    assert.equal(paths.recoveryRoot, null)
  }
})

test("the event log root is taken from its own variable, not derived twice", () => {
  const paths = resolveCodevalancheRecoveryPaths({
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/data/codevalanche",
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: "/elsewhere/agent-events",
  })
  assert.equal(paths.eventLogRoot, "/elsewhere/agent-events")
})

test("with no explicit event log root, the desktop default location is used", () => {
  const paths = resolveCodevalancheRecoveryPaths({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: "/data/codevalanche" })
  assert.equal(paths.eventLogRoot, path.join("/data/codevalanche", "agent-events-v2"))
})

// --------------------------------------------------------------------------
// Liveness
// --------------------------------------------------------------------------

test("a live lease held by this very process is a run of this app, another process's is a live worker", () => {
  const rootDir = tempRoot("lease-live")
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(rootDir, "run_1")
  fs.mkdirSync(path.dirname(leasePath), { recursive: true })
  fs.writeFileSync(leasePath, JSON.stringify({
    v: 1,
    runId: "run_1",
    ownerId: "owner",
    runtimeInstanceId: "instance",
    processId: process.pid,
    processStartFingerprint: "a".repeat(64),
    token: "11111111-1111-4111-8111-111111111111",
    acquiredAt: "2026-08-24T10:00:00.000Z",
    heartbeatAt: "2026-08-24T10:00:00.000Z",
    expiresAt: "2999-01-01T00:00:00.000Z",
  }), "utf8")

  assert.equal(readCodevalancheAgentRunWorkerLeaseLiveness({ rootDir, runId: "run_1" }), "live")
  assert.equal(probeCodevalancheRecoveryRunLiveness({ eventLogRoot: rootDir, runId: "run_1" }), "worker_in_this_app")

  const lease = JSON.parse(fs.readFileSync(leasePath, "utf8"))
  fs.writeFileSync(leasePath, JSON.stringify({ ...lease, processId: process.pid + 1 }), "utf8")
  assert.equal(probeCodevalancheRecoveryRunLiveness({ eventLogRoot: rootDir, runId: "run_1" }), "worker_live")
})

test("no lease at all means the worker is gone", () => {
  const rootDir = tempRoot("lease-missing")
  assert.equal(readCodevalancheAgentRunWorkerLeaseLiveness({ rootDir, runId: "run_1" }), "missing")
  assert.equal(probeCodevalancheRecoveryRunLiveness({ eventLogRoot: rootDir, runId: "run_1" }), "worker_dead")
})

test("an expired lease over a dead pid means the worker is gone", () => {
  const rootDir = tempRoot("lease-dead")
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(rootDir, "run_1")
  fs.mkdirSync(path.dirname(leasePath), { recursive: true })
  fs.writeFileSync(leasePath, JSON.stringify({
    v: 1,
    runId: "run_1",
    ownerId: "owner",
    runtimeInstanceId: "instance",
    processId: 999_999,
    processStartFingerprint: "a".repeat(64),
    token: "11111111-1111-4111-8111-111111111111",
    acquiredAt: "2026-08-24T10:00:00.000Z",
    heartbeatAt: "2026-08-24T10:00:00.000Z",
    expiresAt: "2026-08-24T10:00:02.000Z",
  }), "utf8")

  assert.equal(
    probeCodevalancheRecoveryRunLiveness({
      eventLogRoot: rootDir,
      runId: "run_1",
      // Pinned rather than left to the wall clock: a lease whose expiry is
      // near "now" would make this test pass or fail by the hour.
      nowMs: Date.parse("2026-08-24T10:00:05.000Z"),
      isProcessAlive: () => false,
    }),
    "worker_dead",
  )
})

test("an unparseable lease is unknown, never taken as a dead worker", () => {
  const rootDir = tempRoot("lease-corrupt")
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(rootDir, "run_1")
  fs.mkdirSync(path.dirname(leasePath), { recursive: true })
  fs.writeFileSync(leasePath, "{ truncated", "utf8")

  assert.equal(readCodevalancheAgentRunWorkerLeaseLiveness({ rootDir, runId: "run_1" }), "unknown")
  assert.equal(probeCodevalancheRecoveryRunLiveness({ eventLogRoot: rootDir, runId: "run_1" }), "unknown")
})

test("no event log root at all is unknown liveness, not a dead worker", () => {
  assert.equal(probeCodevalancheRecoveryRunLiveness({ eventLogRoot: null, runId: "run_1" }), "unknown")
})

test("no run id is unknown liveness", () => {
  assert.equal(probeCodevalancheRecoveryRunLiveness({ eventLogRoot: tempRoot("no-run"), runId: null }), "unknown")
})

test("the pre-existing boolean lease reading is unchanged by the new classification", () => {
  const rootDir = tempRoot("lease-parity")
  const leasePath = resolveCodevalancheAgentRunWorkerLeasePath(rootDir, "run_1")
  fs.mkdirSync(path.dirname(leasePath), { recursive: true })

  // missing
  assert.equal(isCodevalancheAgentRunWorkerLeaseActive({ rootDir, runId: "run_1" }), false)
  // unknown must still count as active for the mutation gate
  fs.writeFileSync(leasePath, "{ truncated", "utf8")
  assert.equal(isCodevalancheAgentRunWorkerLeaseActive({ rootDir, runId: "run_1" }), true)
})

// --------------------------------------------------------------------------
// Changed files
// --------------------------------------------------------------------------

// Shaped like real `git status --porcelain=v2 -z` output: NUL-terminated
// records, and for a rename the new and old paths are two NUL-separated fields.
const NUL = "\u0000"
const OID = "a".repeat(40)
const CLEAN_STATUS = `# branch.oid ${OID}${NUL}# branch.head main${NUL}`

function statusWith(records: readonly string[]): string {
  return `${CLEAN_STATUS}${records.map((record) => `${record}${NUL}`).join("")}`
}

async function readWith(stdout: string, exitCode = 0) {
  return readCodevalancheRecoveryChangedFiles({
    workspaceRoot: "/tmp/project",
    runGit: async () => ({ exitCode, stdout, stderr: exitCode === 0 ? "" : "fatal: not a git repository" }),
    statIndex: async () => ({ mtimeMs: 1, sizeBytes: 1 }),
  })
}

test("a modified file is reported as modified", async () => {
  const reading = await readWith(statusWith([`1 .M N... 100644 100644 100644 ${OID} ${OID} src/a.ts`]))
  assert.equal(reading.state, "available")
  assert.ok(reading.state === "available")
  assert.deepEqual(reading.files, [{ path: "src/a.ts", change: "modified" }])
})

test("an untracked file is reported as added", async () => {
  const reading = await readWith(statusWith(["? src/new.ts"]))
  assert.ok(reading.state === "available")
  assert.deepEqual(reading.files, [{ path: "src/new.ts", change: "added" }])
})

test("a deleted file is reported as deleted", async () => {
  const reading = await readWith(statusWith([`1 .D N... 100644 100644 000000 ${OID} ${OID} src/gone.ts`]))
  assert.ok(reading.state === "available")
  assert.deepEqual(reading.files, [{ path: "src/gone.ts", change: "deleted" }])
})

test("a renamed file is reported as renamed", async () => {
  const reading = await readWith(
    statusWith([`2 R. N... 100644 100644 100644 ${OID} ${OID} R100 src/new.ts${NUL}src/old.ts`]),
  )
  assert.ok(reading.state === "available")
  assert.deepEqual(reading.files, [{ path: "src/new.ts", change: "renamed" }])
})

test("a clean tree reports zero files, which is a real answer", async () => {
  const reading = await readWith(CLEAN_STATUS)
  assert.equal(reading.state, "available")
  assert.ok(reading.state === "available")
  assert.deepEqual(reading.files, [])
})

test("a git failure is unavailable with a reason, never an empty change list", async () => {
  const reading = await readWith("", 128)
  assert.equal(reading.state, "unavailable")
  assert.ok(reading.state === "unavailable")
  assert.equal(reading.reason, "not_a_git_repository")
})

test("a git runner that throws is unavailable, not a crash during recovery", async () => {
  const reading = await readCodevalancheRecoveryChangedFiles({
    workspaceRoot: "/tmp/project",
    runGit: async () => {
      throw new Error("spawn git ENOENT")
    },
    statIndex: async () => ({ mtimeMs: 1, sizeBytes: 1 }),
  })
  assert.ok(reading.state === "unavailable")
  assert.match(reading.reason, /ENOENT/u)
})

test("unparseable git output is unavailable rather than a partial change list", async () => {
  const reading = await readWith(`this is not porcelain v2 at all${NUL}`)
  assert.equal(reading.state, "unavailable")
})

test("no workspace root is unavailable with a stated reason", async () => {
  const reading = await readCodevalancheRecoveryChangedFiles({
    workspaceRoot: null,
    runGit: async () => {
      throw new Error("must not be called")
    },
  })
  assert.ok(reading.state === "unavailable")
  assert.equal(reading.reason, "workspace_root_unknown")
})

test("ignored files are not presented as the user's changes", async () => {
  const reading = await readWith(statusWith(["! node_modules/x.js", "? src/new.ts"]))
  assert.ok(reading.state === "available")
  assert.deepEqual(reading.files.map((file) => file.path), ["src/new.ts"])
})

// --------------------------------------------------------------------------
// Against a real repository
// --------------------------------------------------------------------------

test("a real git repository with real edits is read through the default runner", async () => {
  const repo = tempRoot("real-git")
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } })

  const init = git("init", "--quiet", "--initial-branch=main")
  if (init.status !== 0) {
    // A machine with no git is a machine that cannot run this assertion; say so
    // rather than passing quietly.
    assert.fail(`git init failed, cannot verify the real-repository path: ${init.stderr}`)
  }
  git("config", "user.email", "test@example.invalid")
  git("config", "user.name", "Codevalanche Recovery Test")
  fs.writeFileSync(path.join(repo, "kept.ts"), "export const a = 1\n", "utf8")
  fs.writeFileSync(path.join(repo, "removed.ts"), "export const b = 2\n", "utf8")
  git("add", ".")
  git("commit", "--quiet", "-m", "seed")

  // Now make the three edits an interrupted agent typically leaves behind.
  fs.writeFileSync(path.join(repo, "kept.ts"), "export const a = 99\n", "utf8")
  fs.rmSync(path.join(repo, "removed.ts"))
  fs.writeFileSync(path.join(repo, "added.ts"), "export const c = 3\n", "utf8")

  const reading = await readCodevalancheRecoveryChangedFiles({ workspaceRoot: repo })
  assert.equal(reading.state, "available", JSON.stringify(reading))
  assert.ok(reading.state === "available")
  assert.deepEqual(
    [...reading.files].sort((left, right) => left.path.localeCompare(right.path)),
    [
      { path: "added.ts", change: "added" },
      { path: "kept.ts", change: "modified" },
      { path: "removed.ts", change: "deleted" },
    ],
  )
})

test("a directory that is not a repository is unavailable, not an empty change list", async () => {
  const reading = await readCodevalancheRecoveryChangedFiles({ workspaceRoot: tempRoot("not-a-repo") })
  assert.equal(reading.state, "unavailable", JSON.stringify(reading))
})
