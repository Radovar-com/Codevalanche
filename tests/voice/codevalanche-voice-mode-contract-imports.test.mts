import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { withVoicePlaybackPlace } from "../../lib/codevalanche/voice/codevalancheVoiceHandsFreeConversations.ts"
import { sameVoiceOrigin } from "../../lib/codevalanche/voice/codevalancheVoiceInterruption.ts"

const CONTRACT = "app/studio/_components/codevalancheVoiceModeContract.ts"

function importedFiles(file: string): string[] {
  const text = readFileSync(file, "utf8")
  const specifiers = [...text.matchAll(/(?:from\s+|import\()\s*"([^"]+)"/gu)].map((match) => match[1]!)
  return specifiers.map((specifier) => specifier.startsWith("@/")
    ? specifier.slice(2)
    : path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)))
}

test("the voice reply shapes the voice mode contract names come from the shared contracts, not from the voice runtime", () => {
  const reach = importedFiles(CONTRACT)
  assert.ok(reach.includes("lib/contracts/voice/codevalancheVoiceReplyContract.ts"))
  assert.ok(!reach.includes("lib/codevalanche/voice/codevalancheVoiceHandsFreeConversations.ts"))
  assert.ok(!reach.includes("lib/codevalanche/voice/codevalancheVoiceInterruption.ts"))
})

test("the moved shapes still drive playback place and answer origin", () => {
  assert.equal(withVoicePlaybackPlace("go on", { part: 2, words: 7 }), "go on\n\n[Playback of your last reply stopped near word 7 of spoken block 2.]")
  assert.equal(sameVoiceOrigin({ runId: "a", beforeSteer: "s" }, { runId: "a", beforeSteer: "s" }), true)
  assert.equal(sameVoiceOrigin({ runId: "a" }, { runId: "b" }), false)
})
