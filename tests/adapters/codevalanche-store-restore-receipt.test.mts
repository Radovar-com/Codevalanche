import assert from "node:assert/strict"
import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { getEnvironment } from "../../lib/config/environment.ts"
import { readStoreRestoreReceipt, type StoreRestoreReceipt } from "../../lib/desktop/codevalancheStoreRestoreContract.ts"
import { assertGradersAreTheRealProductReaders, assertGradingAuthority, findRustSatellite,
  gradeObservation, runNegativeControls, startSatelliteProcess } from "../helpers/rustSatelliteHarness.mts"

test("the restore command has a real reader and never confuses success with refusal", async () => {
  const entry = findRustSatellite("store-restore")
  assertGradingAuthority(entry)
  await assertGradersAreTheRealProductReaders(entry)
  for (const bad of [null, true, { ok:true }, {ok:true,copies:["x","x"]},
    {ok:false,code:"invalid",detail:"error"}, {ok:true,copies:[],error:"failed"},
    {ok:true,report:{restored_from:"A", replaced:["A"]}}, {ok:true,report:{restored_from:"A",replaced:[]}}]) {
    assert.equal(readStoreRestoreReceipt(bad),null)
  }
})

// Offline fixture only. Build with cargo build --locked -p codevalanche-store --bin codevalanche-store-restore.
const target = getEnvironment().CARGO_TARGET_DIR
const exe = target && join(target, "debug",
  "codevalanche-store-restore" + (process.platform === "win32" ? ".exe" : ""))

test("the offline helper lists, refuses an invalid copy and preserves the database it replaces", {
  skip: !exe || !existsSync(exe) ? "build codevalanche-store-restore in CARGO_TARGET_DIR first" : false,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(),"restore-receipt-"))
  const live = join(dir, "state.sqlite")
  const copy = live + ".pre-migration-v1-20261212T010000Z.sqlite"
  const broken = join(dir, "broken.sqlite")
  function make(path: string, marker: number) {
    const db = new DatabaseSync(path)
    try { db.exec("PRAGMA application_id=0x43565354; PRAGMA user_version=1; CREATE TABLE sample(marker); INSERT INTO sample VALUES (" + marker + ")") }
    finally { db.close() }
  }
  function marker(path: string) {
    const db = new DatabaseSync(path,{readOnly:true})
    try { return db.prepare("SELECT marker FROM sample").get()?.marker }
    finally { db.close() }
  }
  async function observe(args: string[], exit: number) {
    const cmd = startSatelliteProcess(exe!,args,{cwd:dir})
    const response = await cmd.observeStdoutJsonLine("store restore")
    assert.equal(await cmd.waitForExit("store restore"),exit)
    const parsed = gradeObservation<StoreRestoreReceipt>("store-restore","receipt",response,"offline database tool")
    assert.equal(runNegativeControls("store-restore","receipt",response).length,3)
    return parsed
  }
  make(live,20)
  make(copy,10)
  writeFileSync(broken,"unreadable")
  assert.deepEqual(await observe(["list",live],0),{ok:true,copies:[copy]})
  assert.equal((await observe(["restore",live,broken],2)).ok,false)
  assert.equal(marker(live),20)
  const success = await observe(["restore",live,copy],0)
  assert.ok(success.ok && "report" in success)
  assert.equal(success.report.restored_from,copy)
  assert.equal(marker(live),10)
  assert.equal(marker(success.report.replaced.find(p=>p.startsWith(live+".replaced-"))!),20)
})
