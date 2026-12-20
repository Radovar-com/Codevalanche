import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { matchesGlob } from "node:path"
import test from "node:test"

const { default: config } = await import("../../next.config.mjs")
test("Next standalone trace excludes repository-only logo sources", () => {
  const patterns = config.outputFileTracingExcludes["/*"] ?? config.outputFileTracingExcludes["*"]
  assert.ok(patterns.some((pattern: string) => matchesGlob("./logo/codevalanche_logo7_refined_vector.svg", pattern)))

})

test("built Next manifests contain no repository-only logos or audit evidence", () => {
  const manifests = globSync(".next/server/**/*.nft.json")
  assert.ok(manifests.length > 0, "run npm run build before the artifact test")
  for (const file of manifests) {
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { files: string[] }
    assert.ok(!manifest.files.some(entry => /(?:^|\/)(?:logo|audit)\//.test(entry)), file)
  }
})

test("staging also removes build-only verifier and audit evidence from physical standalone", async () => {
  const { isRepositoryOnlyCodevalancheBundlePath } = await import("../../scripts/codevalanche-desktop-standalone-path-policy.mjs")
  for (const file of ["scripts/verify-codevalanche-neutrality.mjs", "audit/ASTRA-42.md", "scripts/audit/inventory-zod.mjs"]) assert.equal(isRepositoryOnlyCodevalancheBundlePath(file), true, file)
})
