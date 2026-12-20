import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { parse } from "yaml"

const source = readFileSync(new URL("../../.github/workflows/codevalanche-security-audit.yml", import.meta.url), "utf8")
const { jobs } = parse(source)

test("the RustSec workflow pins a CVSS4-capable cargo-audit and keeps the existing audit gates", () => {
  const { steps } = jobs["cargo-audit"]
  const install = steps.findIndex(step => step.name === "Install pinned Rust toolchain and cargo-audit")
  const audit = steps.findIndex(step => step.name === "Audit every committed Cargo.lock")
  assert.ok(install >= 0 && install < audit)
  const commands = steps[install].run.split("\n").map(line => line.trim())
  assert.ok(commands.includes("cargo install cargo-audit --locked --version 0.23.0"), "cargo-audit must be pinned to the release with CVSS4 advisory support")
  assert.match(steps[audit].run, /git ls-files -- '\*Cargo\.lock' \| grep -v '\^tests\//)
  assert.match(steps[audit].run, /if ! cargo audit --file "\$lock"; then/)
  assert.match(steps[audit].run, /\bexit \$failed\b/)
  assert.match(steps[audit].run, /no Cargo\.lock found; the audit would be vacuous/)
  assert.ok(steps.every(step => !step.uses?.includes("upload-artifact")), "keep audit reports on the runner")
})
