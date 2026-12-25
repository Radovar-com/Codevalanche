/**
 * Grades the real `codevalanche-store-restore` binary of
 * desktop/native/rust/codevalanche-store: it is built, run, and its exit code
 * and JSON line are checked. It is the owner's tool for putting back the copy
 * made before a database migration.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { gradeObservation, prepareRustSatellite, runNegativeControls, startSatelliteProcess } from "../helpers/rustSatelliteHarness.mts"
import type { StoreRestoreReceipt } from "../../lib/desktop/codevalancheStoreRestoreContract.ts"

const satellite = "store-restore"
const executable = (await prepareRustSatellite(satellite))["codevalanche-store-restore"]

async function observe(args: string[]) {
  const child = startSatelliteProcess(executable, args)
  const kind = args[0] === "list" ? "list" : "error"
  const observation = await child.observeStdoutJsonLine(kind, 60_000)
  const status = await child.waitForExit(kind, 60_000)
  if (kind === "list") gradeObservation(satellite, "list", observation, "pre-migration copies")
  else gradeObservation(satellite, "error", observation, "restore refusal")
  return { status, stdout: child.stdoutText(), stderr: child.log() }
}

function run(args: string[]) {
  const result = spawnSync(executable, args, { encoding: "utf8", windowsHide: true, timeout: 60_000 })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

test("list on an empty folder reports no copies and exits 0", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "store-restore-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const result = await observe(["list", path.join(dir, "app.sqlite")])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, copies: [] })
})

test("list reports the pre-migration copies that sit next to the database, and only those", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "store-restore-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = path.join(dir, "app.sqlite")
  const copy = path.join(dir, "app.sqlite.pre-migration-v7.sqlite")
  writeFileSync(copy, "x")
  writeFileSync(path.join(dir, "other.sqlite.pre-migration-v7.sqlite"), "x")
  const result = await observe(["list", db])
  assert.equal(result.status, 0, result.stderr)
  const parsed = JSON.parse(result.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.copies.length, 1)
  assert.equal(path.basename(parsed.copies[0]), path.basename(copy))
})

test("restore with a copy that does not exist fails with a nonzero exit and ok:false", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "store-restore-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = path.join(dir, "app.sqlite")
  writeFileSync(db, "not really a database")
  const result = await observe(["restore", db, path.join(dir, "missing.sqlite")])
  assert.notEqual(result.status, 0)
  const parsed = JSON.parse(result.stdout)
  assert.equal(parsed.ok, false)
  assert.equal(typeof parsed.code, "string")
})

test("restore on a base with no database refuses and does not create one", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "store-restore-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const result = await observe(["restore", path.join(dir, "app.sqlite"), path.join(dir, "missing.sqlite")])
  assert.notEqual(result.status, 0)
  assert.equal(JSON.parse(result.stdout).ok, false)
})

test("restore of a checked copy puts it back, keeps the replaced database and answers a graded receipt", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "store-restore-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const live = path.join(dir, "state.sqlite")
  const copy = live + ".pre-migration-v1-20261212T010000Z.sqlite"
  const make = (file: string, marker: number) => {
    const db = new DatabaseSync(file)
    try { db.exec("PRAGMA application_id=0x43565354; PRAGMA user_version=1; CREATE TABLE sample(marker); INSERT INTO sample VALUES (" + marker + ")") }
    finally { db.close() }
  }
  const marker = (file: string) => {
    const db = new DatabaseSync(file, { readOnly: true })
    try { return db.prepare("SELECT marker FROM sample").get()?.marker }
    finally { db.close() }
  }
  make(live, 20)
  make(copy, 10)
  const child = startSatelliteProcess(executable, ["restore", live, copy])
  const observation = await child.observeStdoutJsonLine("receipt", 60_000)
  assert.equal(await child.waitForExit("receipt", 60_000), 0, child.log())
  const receipt = gradeObservation<StoreRestoreReceipt>(satellite, "receipt", observation, "restored copy")
  assert.equal(runNegativeControls(satellite, "receipt", observation).length, 3)
  assert.ok(receipt.ok && "report" in receipt)
  assert.equal(receipt.report.restored_from, copy)
  assert.ok(receipt.report.replaced.length > 0)
  for (const kept of receipt.report.replaced) assert.equal(marker(kept), 20)
  assert.equal(marker(live), 10)
})

test("unknown usage exits 64 with a usage line on stderr", () => {
  const result = run(["nonsense"])
  assert.equal(result.status, 64)
  assert.match(result.stderr, /usage: codevalanche-store-restore/)
})
