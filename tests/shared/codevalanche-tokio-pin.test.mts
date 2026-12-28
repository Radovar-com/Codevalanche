import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"

const tokio = (file: string) => [...readFileSync(file, "utf8").matchAll(/name = "tokio"\r?\nversion = "([^"]+)"/gu)].map(match => match[1])

test("the shell, the engine and their test harnesses resolve one Tokio", () => {
  // The shell used to run 1.53.3 while the engine and its tests ran 1.54.1.
  const locks = execFileSync("git", ["ls-files", "*Cargo.lock"], { encoding: "utf8" }).trim().split("\n")
    .filter(file => !file.startsWith("audit/") && tokio(file).length > 0)
  const [engine, ...extra] = tokio("desktop/native/rust/Cargo.lock")
  assert.deepEqual(extra, [])
  // The shell, the engine and the six harnesses that build with Tokio; a pattern that finds fewer proves nothing.
  assert.ok(locks.length >= 8)
  assert.notEqual(engine, "1.54.0") // CVE-2026-115567
  for (const file of locks) assert.deepEqual(tokio(file), [engine], file)
})
