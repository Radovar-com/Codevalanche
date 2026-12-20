import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import {
  prepareStudioChatAttachment,
  STUDIO_CHAT_ATTACHMENT_MAX_BYTES,
} from "../../app/studio/_components/containers/studioChatAttachmentModel.ts"
import { isStudioContainerError } from "../../app/studio/_components/containers/studioContainerErrors.ts"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

test("Studio chat attachment UI keeps count, size, and supported type policy aligned", async () => {
  const attachmentModelSource = await fs.readFile("app/studio/_components/containers/studioChatAttachmentModel.ts", "utf8")
  const attachmentsHookSource = await fs.readFile("app/studio/_components/containers/useStudioChatAttachments.ts", "utf8")
  const attachmentRejectionSource = await fs.readFile("app/studio/_components/containers/studioChatAttachmentRejection.ts", "utf8")
  const panelSource = readCodevalancheStudioChatPanelSource()
  const composerAttachmentsSource = await fs.readFile("app/studio/_components/CodevalancheStudioChatComposerAttachments.tsx", "utf8")

  // The count is NOT a literal here any more: fc8d7c1e5 raised the shared cap
  // and this copy stayed at 8, so the composer refused files that storage, the
  // native execution door and the durable queue all accept. The one source is
  // CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT; agreement across all four
  // caps is pinned in codevalanche-workspace-chat-attachments-parity.test.mts.
  assert.match(
    attachmentModelSource,
    /STUDIO_CHAT_ATTACHMENT_MAX_COUNT = CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT/,
  )
  assert.match(attachmentModelSource, /STUDIO_CHAT_ATTACHMENT_MAX_BYTES = 10 \* 1024 \* 1024/)
  assert.match(attachmentModelSource, /STUDIO_CHAT_ATTACHMENT_MAX_BYTES_LABEL = "10 MB"/)
  assert.match(attachmentModelSource, /"application\/json"/)
  assert.match(attachmentModelSource, /\["\.json", "application\/json"\]/)
  // The count refusal is said through the bundle, counted by the same shared cap (live register #84).
  assert.match(attachmentRejectionSource, /studioT\("studio\.attachment\.tooMany", \{ count: STUDIO_CHAT_ATTACHMENT_MAX_COUNT \}\)/)
  assert.match(
    await fs.readFile("lib/localization/bundles/enStudio.ts", "utf8"),
    /"studio\.attachment\.tooMany": \{\r?\n\s+"one": "You can attach up to \{count\} file\.",\r?\n\s+"other": "You can attach up to \{count\} files\."/,
  )
  // The size refusal is a Studio key the composer says with the same label (#194).
  const oversizedFile = new File([new Uint8Array(STUDIO_CHAT_ATTACHMENT_MAX_BYTES + 1)], "oversized.txt", { type: "text/plain" })
  await assert.rejects(
    prepareStudioChatAttachment(oversizedFile),
    (error: unknown) => isStudioContainerError(error, "studio.attachment.overLimit"),
  )
  assert.match(
    await fs.readFile("lib/localization/bundles/enStudio.ts", "utf8"),
    /"studio\.attachment\.overLimit": "File is over the \{limit\} limit\."/,
  )
  // The single unsupported file is said through the bundle (live defect #18); English is unchanged there.
  // The translator lives beside the model, not in it: the model is in the streaming-commit graph.
  assert.match(attachmentRejectionSource, /studioT\("studio\.composer\.attachment\.typeNotSupported"\)/)
  assert.doesNotMatch(attachmentModelSource, /codevalancheStudioLocalization/)
  assert.match(
    await fs.readFile("lib/localization/bundles/enStudio.ts", "utf8"),
    /"studio\.composer\.attachment\.typeNotSupported": "This file type is not supported\."/,
  )
  assert.match(attachmentModelSource, /return "studio\.attachment\.supportedTypes"/)
  const englishMessages = await fs.readFile("lib/localization/bundles/enStudio.ts", "utf8")
  const supportedTypes = /"studio\.attachment\.supportedTypes": "([^"]+)"/.exec(englishMessages)?.[1]
  assert.ok(supportedTypes, "Studio tells people which attachments are supported")
  assert.deepEqual(
    supportedTypes.match(/\b(?:TXT|JSON|Markdown|YAML|XML|CSV|LOG|TS|JS|PY|CSS|HTML|SQL|TOML)\b/g),
    ["TXT", "JSON", "Markdown", "YAML", "XML", "CSV", "LOG", "TS", "JS", "PY", "CSS", "HTML", "SQL", "TOML"],
  )
  assert.match(attachmentsHookSource, /resolveStudioChatAttachmentRejectionMessage/)
  assert.match(panelSource, /attachmentFeedback/)
  assert.match(composerAttachmentsSource, /studioT\("studio\.core\.dismissAttachmentMessage"\)/)
  assert.match(composerAttachmentsSource, /application\/json/)
  assert.match(composerAttachmentsSource, /\.json/)
  // Code/data files are supported (2026-07-26 native-attachments spec) but
  // always travel as text/plain; a dedicated JavaScript MIME type would drift
  // from the mirrored server matrix.
  assert.match(attachmentModelSource, /"\.ts", "\.tsx", "\.js", "\.jsx"/)
  assert.match(composerAttachmentsSource, /\.ts,\.tsx,\.js,\.jsx/)
  assert.doesNotMatch(attachmentModelSource, /application\/javascript|text\/javascript/)
})
