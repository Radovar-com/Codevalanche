import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { buildCodexCliAttachmentTurnInput } from "../../lib/desktop/chat/codexCliAttachmentInput.ts"
import { buildCodexCliNativeInput } from "../../lib/desktop/codexCliRunAdmission.ts"
import type { CodevalancheDesktopNativeAttachment } from "../../lib/desktop/chat/codevalancheDesktopNativeAttachments.ts"

function attachment(
  overrides: Partial<CodevalancheDesktopNativeAttachment> & Pick<CodevalancheDesktopNativeAttachment, "id">,
): CodevalancheDesktopNativeAttachment {
  return {
    fileName: "notes.md",
    mimeType: "text/markdown",
    sizeBytes: 173,
    kind: "document",
    absolutePath: `C:\\ws\\.creator\\chat-attachments\\native\\run-1\\${overrides.id}-notes.md`,
    workspaceRelativePath: `.creator/chat-attachments/native/run-1/${overrides.id}-notes.md`,
    ...overrides,
  }
}

test("no attachments produce no extra turn input", () => {
  const built = buildCodexCliAttachmentTurnInput([])
  assert.deepEqual(built.items, [])
  assert.equal(built.fileReferenceText, "")
  assert.equal(built.referencedFileCount, 0)
  assert.equal(built.localImageCount, 0)
})

test("an image still travels as a localImage item", () => {
  const image = attachment({
    id: "att_img",
    fileName: "marker.png",
    mimeType: "image/png",
    kind: "image",
    absolutePath: "C:\\ws\\.creator\\chat-attachments\\native\\run-1\\att_img-marker.png",
    workspaceRelativePath: ".creator/chat-attachments/native/run-1/att_img-marker.png",
  })
  const built = buildCodexCliAttachmentTurnInput([image])
  assert.deepEqual(built.items, [{ type: "localImage", path: image.absolutePath }])
  assert.equal(built.localImageCount, 1)
  assert.equal(built.referencedFileCount, 0)
})

test("a document is NAMED to the model, not only mentioned to the CLI", () => {
  const document = attachment({
    id: "att_txt",
    fileName: "marker.txt",
    mimeType: "text/plain",
    absolutePath: "C:\\ws\\.creator\\chat-attachments\\native\\run-1\\att_txt-marker.txt",
    workspaceRelativePath: ".creator/chat-attachments/native/run-1/att_txt-marker.txt",
  })
  const built = buildCodexCliAttachmentTurnInput([document])

  const mention = built.items.find((item) => item.type === "mention")
  assert.ok(mention, "the CLI's own mention item must survive: the turn acknowledgement matches on it")
  assert.equal((mention as { path: string }).path, document.absolutePath)

  // The break this test was written for: the Codex app-server drops a
  // `mention` item from the model turn, so a document attachment reached the
  // model as literally nothing — not even a file name. #55: it is named by
  // its path alone, in the user's own text, never in a sentence of the app's.
  const texts = built.fileReferenceText
  assert.match(texts, /marker\.txt/, "the model must be told the file exists")
  assert.match(
    texts,
    /\.creator\/chat-attachments\/native\/run-1\/att_txt-marker\.txt/,
    "the model must be told where to read it",
  )
  assert.equal(built.items.some((item) => item.type === "text"), false, "no text item of the app's own")
  assert.equal(built.referencedFileCount, 1)
})

// #55 (owner, 11 Oct 2026): the exact turn input. One text item -- the user's
// words, then the file paths, as a file picked with `@` in Codex's composer is
// written into the text -- and the native items. Two text items would be fused
// with no separator by a Responses facade (H-L10B-14), so there is one.
test("#55: the turn input is the user's text with the file paths, then the native items, and nothing else", () => {
  const document = attachment({ id: "att_txt", fileName: "marker.txt", mimeType: "text/plain",
    absolutePath: "C:\\ws\\att_txt-marker.txt", workspaceRelativePath: ".creator/att_txt-marker.txt" })
  const image = attachment({ id: "att_img", fileName: "shot.png", mimeType: "image/png", kind: "image",
    absolutePath: "C:\\ws\\att_img-shot.png", workspaceRelativePath: ".creator/att_img-shot.png" })
  const spaced = attachment({ id: "att_sp", absolutePath: "C:\\My Docs\\att_sp-notes.md", workspaceRelativePath: "C:/My Docs/att_sp-notes.md" })
  const built = buildCodexCliAttachmentTurnInput([image, document, spaced])
  assert.deepEqual(buildCodexCliNativeInput({ modelPrompt: "Compare them", questionAnswerText: null, attachmentItems: built.items, fileReferenceText: built.fileReferenceText }), [
    { type: "text", text: "Compare them\n\n.creator/att_txt-marker.txt \"C:/My Docs/att_sp-notes.md\"", text_elements: [] },
    { type: "localImage", path: image.absolutePath },
    { type: "mention", name: "marker.txt", path: document.absolutePath },
    { type: "mention", name: "notes.md", path: spaced.absolutePath },
  ])
  const imageOnly = buildCodexCliAttachmentTurnInput([image])
  assert.deepEqual(buildCodexCliNativeInput({ modelPrompt: "", questionAnswerText: null, attachmentItems: imageOnly.items, fileReferenceText: imageOnly.fileReferenceText }), [
    { type: "localImage", path: image.absolutePath },
  ])
  const fileOnly = buildCodexCliAttachmentTurnInput([document])
  assert.deepEqual(buildCodexCliNativeInput({ modelPrompt: "", questionAnswerText: null, attachmentItems: fileOnly.items, fileReferenceText: fileOnly.fileReferenceText }), [
    { type: "text", text: ".creator/att_txt-marker.txt", text_elements: [] },
    { type: "mention", name: "marker.txt", path: document.absolutePath },
  ])
})

test("mixed batches name every document exactly once and keep user order", () => {
  const items = buildCodexCliAttachmentTurnInput([
    attachment({
      id: "att_img",
      fileName: "shot.png",
      mimeType: "image/png",
      kind: "image",
      absolutePath: "C:\\ws\\shot.png",
      workspaceRelativePath: "shot.png",
    }),
    attachment({ id: "att_a", fileName: "a.txt", mimeType: "text/plain" }),
    attachment({ id: "att_b", fileName: "b.json", mimeType: "application/json" }),
  ])
  assert.equal(items.localImageCount, 1)
  assert.equal(items.referencedFileCount, 2)
  // #55: a document is named by its path; the fixture's paths carry the ids.
  const text = items.fileReferenceText
  assert.equal((text.match(/att_a-/g) || []).length, 1)
  assert.equal((text.match(/att_b-/g) || []).length, 1)
  assert.ok(text.indexOf("att_a-") < text.indexOf("att_b-"), "the user's order is preserved")
  // Every attachment keeps a path-bearing item so the turn acknowledgement,
  // which matches on resolved paths, still covers the whole batch.
  const paths = new Set(
    items.items
      .filter((item) => item.type === "localImage" || item.type === "mention")
      .map((item) => String((item as { path: string }).path)),
  )
  assert.equal(paths.size, 3)
})
