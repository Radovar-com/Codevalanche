import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

test("Mermaid chat routes through a local image renderer instead of the executable CDN frame", async () => {
  const source = await readFile(new URL("../../app/studio/_components/CodevalancheStudioAssistantLiveVisual.tsx", import.meta.url), "utf8")
  assert.match(source, /kind === "mermaid"[\s\S]*?<CodevalancheStudioAssistantMermaid/u)
})

test("PDF first page and SVG image use the shared attachment dialog", async () => {
  const source = await readFile(new URL("../../app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog.tsx", import.meta.url), "utf8")
  assert.match(source, /<CodevalancheStudioPdfPreview/u)
  assert.match(source, /image\/svg\+xml/u)
  assert.doesNotMatch(source, /<iframe/u)
})

test("legacy executable visual frame no longer accepts Mermaid documents", async () => {
  const { buildCodevalancheLiveVisualDocument } = await import("../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts")
  assert.equal(buildCodevalancheLiveVisualDocument("mermaid", "flowchart LR\nA-->B"), null)
})
