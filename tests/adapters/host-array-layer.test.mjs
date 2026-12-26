import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { posix } from "node:path"
import { findings } from "../../scripts/architecture/policy.mjs"

const host = "lib/desktop/host-contract"
const owner = "lib/core/readExactSerializableArray.ts"
for (const name of ["MobileBridge", "Power", "Pty"]) {
  test(name + " schema reads arrays through the shared contract layer", () => {
    const source = host + "/codevalancheDesktopHost" + name + "Schemas.ts"
    const text = readFileSync(new URL("../../" + source, import.meta.url), "utf8")
    const imports = [...text.matchAll(/^import\s+\{[^}]*\b(?:readExactSerializableArray|isBoundedArray)\b[^}]*\}\s+from\s+["']([^"']+)["']/gm)]
    assert.equal(imports.length, 1)
    const specifier = imports[0][1]
    const resolved = posix.join(posix.dirname(source), specifier)
    const edges = [{ source, dependencies: [{ module: specifier, resolved }] }]
    assert.deepEqual(findings(edges), [])
    assert.equal(resolved, owner)
  })
}

test("the legacy host path re-exports both original functions by identity", async () => {
  const compat = await import("../../lib/desktop/host-contract/readExactSerializableArray.ts")
  const core = await import("../../" + owner)
  assert.equal(typeof core.readExactSerializableArray, "function")
  assert.equal(typeof core.isBoundedArray, "function")
  assert.equal(compat.readExactSerializableArray, core.readExactSerializableArray)
  assert.equal(compat.isBoundedArray, core.isBoundedArray)
})
