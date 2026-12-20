// Astra 3 Dec 2026, Z9 P2: the files each conversation's turns named were kept
// in a module-level Map for the whole renderer life, one entry for every
// conversation ever shown. The list stays bounded, and a conversation that left
// it gets its list back when its transcript is shown again.

import assert from "node:assert/strict"
import test from "node:test"

import * as touched from "../../app/studio/_components/codevalancheStudioConversationTouchedFiles.ts"

const publish = touched.publishCodevalancheStudioConversationTouchedFiles
const read = touched.readCodevalancheStudioConversationTouchedFiles
const LIMIT = (touched as Record<string, unknown>).CODEVALANCHE_STUDIO_TOUCHED_FILES_RETAINED_CONVERSATIONS as number

test("visiting 1,024 conversations keeps a bounded list; the latest stay, a reopened one is rebuilt", () => {
  for (let index = 0; index < 1024; index += 1) publish("w", `c${index}`, [`src/a${index}.ts`, `src/b${index}.ts`])
  let retained = 0
  for (let index = 0; index < 1024; index += 1) if (read("w", `c${index}`)) retained += 1
  assert.equal(retained, LIMIT, "a bounded number of conversations keeps its list in memory")
  assert.deepEqual(read("w", "c1023"), ["src/a1023.ts", "src/b1023.ts"])
  assert.equal(read("w", "c0"), null, "the oldest visit is released")
  // Reopening c0: the transcript publishes its list again.
  publish("w", "c0", ["src/a0.ts"])
  assert.deepEqual(read("w", "c0"), ["src/a0.ts"])
  // Showing an already-known conversation again (same list) keeps it among the latest.
  const kept = 1024 - LIMIT + 1
  publish("w", `c${kept}`, [`src/a${kept}.ts`, `src/b${kept}.ts`])
  for (let index = 0; index < LIMIT - 1; index += 1) publish("w", `n${index}`, ["x.ts"])
  assert.deepEqual(read("w", `c${kept}`), [`src/a${kept}.ts`, `src/b${kept}.ts`])
  assert.equal(read("w", `c${kept + 1}`), null)
})
