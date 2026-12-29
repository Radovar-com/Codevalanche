// A piece moved out of a file that hit its line cap (move only, no behaviour change).
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { matchesPersistedAssistantBody } from "../../app/studio/_components/containers/agentChatPersistedAssistantBodyDigest.ts"

test("persisted assistant body digest matches SHA-256 over UTF-16LE and refuses anything else", async () => {
  const body = "Gata — ăîșț 👋"
  const digest = createHash("sha256").update(Buffer.from(body, "utf16le")).digest("hex")
  assert.equal(await matchesPersistedAssistantBody(body, digest), true)
  assert.equal(await matchesPersistedAssistantBody(body + " ", digest), false)
  assert.equal(await matchesPersistedAssistantBody(body, digest.toUpperCase()), false)
  assert.equal(await matchesPersistedAssistantBody(null, digest), false)
  assert.equal(await matchesPersistedAssistantBody(body, undefined), false)
})
