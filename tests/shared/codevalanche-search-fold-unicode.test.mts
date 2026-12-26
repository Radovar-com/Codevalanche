import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

test("the search leaves alone exactly the Unicode 18 capitals this Node does not know", () => {
  const source = readFileSync("desktop/native/rust/kernel/codevalanche-index-core/src/fold.rs", "utf8")
  const list = /UNFOLDED_UNTIL_NODE_HAS_UNICODE_18: \[char; 4\] =\s*\[([^\]]+)\]/u.exec(source)?.[1] ?? ""
  const held = [...list.matchAll(/\\u\{([0-9A-F]+)\}/gu)].map(match => String.fromCodePoint(Number.parseInt(match[1], 16)))
  assert.equal(held.length, 4)
  // When this fails, Node has Unicode 18: remove the list from fold.rs.
  for (const character of held) assert.equal(character.toLowerCase(), character)
})
