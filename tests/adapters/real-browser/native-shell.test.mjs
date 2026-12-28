// Run only with a newly compiled Codevalanche desktop executable containing
// the native host entry point. The program exits before desktop bootstrap.
import { test } from "node:test"
import assert from "node:assert/strict"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import { getEnvironment } from "../../../lib/config/environment.ts"

const binary = getEnvironment().CV_BROWSER_TEST_DESKTOP_EXE
const origin = "chrome-extension://ddeibnjiopllmlakfchocghemffinakg/"

test("the built desktop executable handles Chrome native messaging before Studio starts", {skip:!binary}, async t => {
  assert.ok(isAbsolute(binary))
  assert.equal(basename(binary),"codevalanche-desktop-shell.exe")
  const dir = await mkdtemp(join(tmpdir(),"cv-browser-shell-"))
  t.after(() => rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100}))
  // A unique executable location guarantees a separate broker endpoint.
  const exe = join(dir,basename(binary))
  await copyFile(binary,exe)
  function host(url) {
    const result = spawnSync(exe,[url,"--parent-window=0"],{
      cwd:dir, windowsHide:true, input:Buffer.alloc(0), timeout:30000,
      env:{SystemRoot:getEnvironment().SystemRoot, USERPROFILE:dir, APPDATA:dir, LOCALAPPDATA:dir, TEMP:dir, TMP:dir}
    })
    assert.ifError(result.error)
    return result
  }
  const rejected = host(origin+"unexpected")
  assert.equal(rejected.status,1)
  assert.equal(rejected.stdout.length,0)
  const accepted = host(origin)
  assert.equal(accepted.status,0)
  assert.ok(accepted.stdout.length>4)
  assert.equal(accepted.stdout.readUInt32LE(0),accepted.stdout.length-4)
  assert.deepEqual(JSON.parse(accepted.stdout.subarray(4).toString("utf8")),
    {v:1,type:"hello",ok:false,error:"broker_unavailable"})
})
