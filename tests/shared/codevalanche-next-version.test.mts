import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const manifest = JSON.parse(readFileSync("package.json", "utf8"))
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"))
const parts = (version: string) => version.split(".").map(Number)

test("Next stays on a release that carries the December 2026 security fixes", () => {
  // 16.5.2 fixed the prefetch URL check (CVE-2026-154810); there is no 16.4.x patch.
  const [major, minor, patch] = parts(manifest.dependencies.next)
  assert.match(manifest.dependencies.next, /^\d+\.\d+\.\d+$/)
  assert.ok(major > 16 || (major === 16 && (minor > 5 || (minor === 5 && patch >= 2))), manifest.dependencies.next)
})

test("every Next package in the lockfile is the same release", () => {
  const version = manifest.dependencies.next
  assert.equal(manifest.devDependencies["@next/bundle-analyzer"], version)
  const next = Object.entries<{ version: string }>(lock.packages)
    .filter(([name]) => /^node_modules\/(?:next|@next\/(?:env|bundle-analyzer|swc-[\w-]+))$/.test(name))
  assert.ok(next.length > 3)
  for (const [name, entry] of next) assert.equal(entry.version, version, name)
})
