import assert from "node:assert/strict"
import { test } from "node:test"

const { planRust } = await import(new URL("../../scripts/testing/impact-rust.mjs", import.meta.url).href)
const root = "desktop/native/rust/"
const sources = {
  [root + "Cargo.toml"]: '[workspace]\nmembers = ["old", "new", "other"]',
  [root + "old/Cargo.toml"]: '[package]\nname = "old"',
  [root + "new/Cargo.toml"]: '[package]\nname = "new"',
  [root + "other/Cargo.toml"]: '[package]\nname = "other"',
  [root + "new/src/lib.rs"]: '#[path = "../../old/src/boundary.rs"]\nmod bridge;',
  [root + "old/src/boundary.rs"]: 'pub mod transport;\n#[path = "lock/reclaim.rs"]\nmod reclaim;',
  [root + "old/src/transport.rs"]: 'mod finite_reads;\nmod errors;',
  [root + "old/src/lock/reclaim.rs"]: '#[path = "../boundary.rs"]\nmod cycle;',
}

test("nested Rust inputs keep their directory owner and schedule every importing crate", () => {
  for (const file of ["boundary.rs", "lock/reclaim.rs", "transport.rs", "transport/finite_reads.rs", "transport/errors/mod.rs"]) {
    const changed = [root + "old/src/" + file]
    const result = planRust(sources, changed)
    assert.deepEqual(result.groups, [{ manifest: root + "Cargo.toml", packages: ["new", "old"] }], file)
    assert.deepEqual(result.covered, changed)
    assert.deepEqual(result.unknown, [])
  }
  assert.deepEqual(planRust(sources, [root + "old/src/unrelated.rs"]).groups[0].packages, ["old"])
})
