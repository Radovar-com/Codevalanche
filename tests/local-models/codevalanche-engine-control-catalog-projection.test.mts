import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { buildCodevalancheEngineControlCatalogProjection } from "../../scripts/generate-codevalanche-engine-control-catalog.mts"

/**
 * The freshness pin the catalog generator names in its header. The Rust control
 * plane bakes `codevalanche-local-ai-catalog.generated.json` in with
 * include_str!, so a catalog change that is not regenerated ships a Rust side
 * that disagrees with the TypeScript catalog. The generator's --check mode is
 * the drift guard; until now nothing ran it, which is how a second artifact it
 * still checked (a load plan template no Rust code reads any more) went missing
 * without a single red test.
 */

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const generator = path.join(repoRoot, "scripts", "generate-codevalanche-engine-control-catalog.mts")
const committed = path.join(
  repoRoot,
  "desktop", "native", "rust", "engine-host", "codevalanche-engine-control", "src",
  "codevalanche-local-ai-catalog.generated.json",
)

test("the committed engine-control catalog projection is the one the generator writes", () => {
  assert.equal(readFileSync(committed, "utf8").replace(/\r\n/g, "\n"), buildCodevalancheEngineControlCatalogProjection())
})

test("the generator's --check mode passes on the committed tree and writes nothing", () => {
  const before = readFileSync(committed, "utf8")
  const run = spawnSync(process.execPath, [
    "--experimental-strip-types",
    "--experimental-specifier-resolution=node",
    generator,
    "--check",
  ], { cwd: repoRoot, encoding: "utf8" })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /projections are fresh/u)
  assert.equal(readFileSync(committed, "utf8"), before)
})

test("the Rust control plane reads the projection it is checked against", () => {
  const catalog = readFileSync(
    path.join(repoRoot, "desktop", "native", "rust", "engine-host", "codevalanche-engine-control", "src", "catalog.rs"),
    "utf8",
  )
  assert.match(catalog, /include_str!\(\s*"codevalanche-local-ai-catalog\.generated\.json"\s*\)/u)
})
