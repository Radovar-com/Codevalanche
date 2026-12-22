import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const read = (file: string) => readFileSync(path.resolve(file), "utf8")
// An internal build such as 1.1.89.3 documents the public 1.1.89.
const version = (JSON.parse(read("package.json")) as { version: string }).version.split(".").slice(0, 3).join(".")

test("the README offers the version this source builds, in every download", () => {
  const readme = read("README.md")
  for (const file of [`Codevalanche-Setup-${version}.exe`, `codevalanche_${version}-1_amd64.deb`, "SHA256SUMS.txt"]) {
    assert.ok(readme.includes(`/releases/download/v${version}/${file}`), `README.md links ${file} of v${version}`)
  }
  const linked = [...readme.matchAll(/\/releases\/download\/v([\d.]+)\//gu)].map(match => match[1])
  assert.deepEqual([...new Set(linked)], [version])
})

test("the changelog starts with the version this source builds", () => {
  const sections = [...read("CHANGELOG.md").matchAll(/^## v(\d+\.\d+\.\d+) /gmu)].map(match => match[1])
  assert.equal(sections[0], version)
})
