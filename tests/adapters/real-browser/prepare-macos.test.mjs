import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { test } from "node:test"

const script = resolve(import.meta.dirname, "../../../scripts/prepare-connected-browser-macos.mjs")
const helpers = ["codevalanche-agent-process-host", "codevalanche-claude-permission-bridge"]

function fixture(t) {
  const root = mkdtempSync(join(import.meta.dirname, "macos fixture "))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = join(root, "Codevalanche.app")
  const dest = join(app, "Contents", "MacOS")
  const bin = join(root, "release")
  mkdirSync(dest, { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(dest, "Codevalanche"), "shell", { mode: 0o755 })
  for (const name of helpers) writeFileSync(join(bin, name), Buffer.from(name + "\0fixture"))
  const run = () => {
    const result = spawnSync(process.execPath, [script, "--app", app, "--bin-dir", bin], {
      cwd: root, encoding: "utf8", timeout: 15000,
    })
    assert.ifError(result.error)
    return result
  }
  return { app, dest, bin, run }
}

test("stages exactly the two helpers beside the shell, then reuses identical files", t => {
  const { dest, bin, run } = fixture(t)
  writeFileSync(join(bin, "unrelated"), "ignored")
  const first = run()
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(readdirSync(dest).sort(), ["Codevalanche", ...helpers])
  assert.equal(readFileSync(join(dest, "Codevalanche"), "utf8"), "shell")
  for (const name of helpers) {
    const path = join(dest, name)
    assert.deepEqual(readFileSync(path), readFileSync(join(bin, name)))
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o755)
  }
  const inodes = () => helpers.map(name => statSync(join(dest, name), { bigint: true }).ino)
  const before = inodes()
  const second = run()
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(inodes(), before)
  assert.deepEqual(JSON.parse(second.stdout).reused, helpers)
  writeFileSync(join(bin, helpers[0]), "rebuilt")
  assert.notEqual(readFileSync(join(dest, helpers[0]), "utf8"), "rebuilt")
  assert.equal(run().status, 1)
})

test("keeps an identical helper and fills only the missing slot", t => {
  const { dest, bin, run } = fixture(t)
  const existing = join(dest, helpers[0])
  writeFileSync(existing, readFileSync(join(bin, helpers[0])), { mode: 0o755 })
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).copied, [helpers[1]])
  assert.deepEqual(JSON.parse(result.stdout).reused, [helpers[0]])
  assert.deepEqual(readFileSync(join(dest, helpers[1])), readFileSync(join(bin, helpers[1])))
})

test("a conflicting second file leaves both destinations untouched", t => {
  const { dest, run } = fixture(t)
  const other = join(dest, helpers[1])
  writeFileSync(other, "different")
  const result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /different.*codevalanche-claude-permission-bridge/i)
  assert.equal(readFileSync(other, "utf8"), "different")
  assert.equal(existsSync(join(dest, helpers[0])), false)
})

test("a missing or empty second input prevents partial staging", t => {
  const { dest, bin, run } = fixture(t)
  const path = join(bin, helpers[1])
  rmSync(path)
  assert.match(run().stderr, /codevalanche-claude-permission-bridge/)
  writeFileSync(path, "")
  assert.match(run().stderr, /empty/i)
  assert.deepEqual(readdirSync(dest), ["Codevalanche"])
})

test("refuses a bundle with a signature directory or no main executable", t => {
  const { app, dest, run } = fixture(t)
  const signature = join(app, "Contents", "_CodeSignature")
  mkdirSync(signature)
  assert.match(run().stderr, /sign/i)
  assert.deepEqual(readdirSync(dest), ["Codevalanche"])
  rmSync(signature, { recursive: true })
  rmSync(join(dest, "Codevalanche"))
  assert.equal(run().status, 1)
  assert.deepEqual(readdirSync(dest), [])
})

test("refuses a redirected MacOS directory", t => {
  const { dest, bin, run } = fixture(t)
  rmSync(dest, { recursive: true })
  writeFileSync(join(bin, "Codevalanche"), "pretend shell")
  symlinkSync(bin, dest, process.platform === "win32" ? "junction" : "dir")
  const result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /directory.*MacOS/i)
})
