import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

const ROOT = path.resolve(import.meta.dirname, "..")
const CENSUS = path.join(ROOT, "scripts", "r300-sloc-census.mjs")

// Code size is a measurement, not a release limit (owner decision 2026-09-08).
// Preserve the filename so the normal authority lane verifies measurement.
test("SLOC census measures tracked and untracked growth without a code ceiling", (t) => {
  const scratch = path.join(ROOT, "scratchpad")
  fs.mkdirSync(scratch, { recursive: true })
  const root = fs.mkdtempSync(path.join(scratch, "sloc-measurement-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (file: string, source: string) => {
    const target = path.join(root, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, source)
  }
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: root, encoding: "utf8", windowsHide: true,
  })
  write(".gitignore", "ignored/\n")
  write("lib/stable.ts", "// A tracked product file\nexport const stable = true\n")
  git("init", "-q")
  git("config", "user.email", "sloc-test@example.invalid")
  git("config", "user.name", "SLOC Measurement Test")
  git("add", ".")
  git("commit", "-qm", "measurement fixture")
  const measure = () => {
    const result = spawnSync(process.execPath, [CENSUS, "--json", "--root", root], {
      cwd: root, encoding: "utf8", windowsHide: true,
    })
    assert.equal(result.status, 0, result.stderr)
    const record = JSON.parse(result.stdout)
    assert.equal(record.censusVersion, "1.2.0")
    return record.typescript
  }
  assert.equal(measure().productCode, 1)

  // Growth larger than the former headroom is accepted and reported exactly.
  write("lib/stable.ts", "export const stable = true\r\nexport const added = true\r\n")
  write("app/newFeature.ts", Array.from({ length: 100 }, (_, i) => `export const value${i} = ${i}`).join("\n"))
  const excluded = [
    "tests/fixture.ts", "lib/example.test.ts", "scripts/helper.mjs",
    "docs/example.ts", "generated/output.ts", "vendor/package.js",
    "lib/generated/output.ts", "lib/vendor/package.js", "ignored/local.ts",
    "playwright.example.config.ts",
  ]
  for (const file of excluded) write(file, "export const excluded = true\n")
  const measurement = measure()
  assert.equal(measurement.productCode, 102)
  assert.equal(measurement.productFiles["lib/stable.ts"], 2)
  assert.equal(measurement.productFiles["app/newFeature.ts"], 100)
  for (const file of excluded) assert.equal(measurement.productFiles[file], undefined, file)
  assert.equal(measurement.productCode, Object.values(measurement.productFiles).reduce<number>((sum, value) => sum + Number(value), 0))
})
