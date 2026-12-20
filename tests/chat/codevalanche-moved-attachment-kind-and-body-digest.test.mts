// Pieces moved out of two files that hit their line caps (move only, no behaviour change).
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { resolveCodevalancheWorkspaceChatAttachmentKind } from "../../lib/codevalanche/workspace/workspaceChatAttachmentMimeContract.ts"
import { matchesPersistedAssistantBody } from "../../app/studio/_components/containers/agentChatPersistedAssistantBodyDigest.ts"

test("attachment kind: images are images, SVG and everything else travel as documents", () => {
  assert.equal(resolveCodevalancheWorkspaceChatAttachmentKind("image/png"), "image")
  assert.equal(resolveCodevalancheWorkspaceChatAttachmentKind("image/webp"), "image")
  assert.equal(resolveCodevalancheWorkspaceChatAttachmentKind("image/svg+xml"), "document")
  assert.equal(resolveCodevalancheWorkspaceChatAttachmentKind("application/pdf"), "document")
  assert.equal(resolveCodevalancheWorkspaceChatAttachmentKind("text/markdown"), "document")
})

test("persisted assistant body digest matches SHA-256 over UTF-16LE and refuses anything else", async () => {
  const body = "Gata — ăîșț 👋"
  const digest = createHash("sha256").update(Buffer.from(body, "utf16le")).digest("hex")
  assert.equal(await matchesPersistedAssistantBody(body, digest), true)
  assert.equal(await matchesPersistedAssistantBody(body + " ", digest), false)
  assert.equal(await matchesPersistedAssistantBody(body, digest.toUpperCase()), false)
  assert.equal(await matchesPersistedAssistantBody(null, digest), false)
  assert.equal(await matchesPersistedAssistantBody(body, undefined), false)
})
