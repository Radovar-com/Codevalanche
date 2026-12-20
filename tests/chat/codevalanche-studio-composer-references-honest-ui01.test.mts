/**
 * Audit UI-01 (26 Sep 2026): COMPOSER REFERENCES NEVER DISABLE SEND FOR NOTHING.
 *
 * No harness declares delivery of a Codevalanche composer reference, so every
 * @ mention, # reference and quote chip made Send refuse with an English
 * sentence about a "harness", and during a run the follow-up was queued (then
 * refused) or steered without its reference. Until a harness declares
 * delivery: "Quote selection" writes the quote into the draft as text every
 * harness reads, the @ and # entries and typed triggers are not offered, and a
 * follow-up carrying a reference is not queued.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

import { appendStudioComposerQuoteAsText } from "../../app/studio/_components/codevalancheStudioComposerQuoteModel.ts"
import { canQueueAgentChatFollowUp } from "../../app/studio/_components/containers/agentChatComposerAdmission.ts"

const read = (relative: string) => readFileSync(path.resolve(import.meta.dirname, "../..", relative), "utf8").replace(/\r\n/g, "\n")

test("a quote becomes a Markdown blockquote appended to what is typed, a blank line after", () => {
  assert.equal(appendStudioComposerQuoteAsText("", { text: "Use SQLite.", truncated: false }), "> Use SQLite.\n\n")
  assert.equal(
    appendStudioComposerQuoteAsText("Why this?", { text: "line one\r\n\r\nline three\n", truncated: false }),
    "Why this?\n\n> line one\n>\n> line three\n\n",
  )
  assert.equal(appendStudioComposerQuoteAsText("Ends with newline\n", { text: "x", truncated: false }), "Ends with newline\n\n> x\n\n")
  assert.equal(appendStudioComposerQuoteAsText("", { text: "cut", truncated: true }), "> cut\n> …\n\n", "a cut quote says so")
})

test("the panel writes the quote as text, closes @ and # while nothing can take them, and does not queue a reference", () => {
  const panel = readCodevalancheStudioChatPanelSource()
  assert.match(panel, /function handleQuoteSelection\(reference: StudioComposerQuoteReference\) \{\s*if \(composerReferencesDeliverable\) \{[\s\S]{0,160}\}\s*[\s\S]{0,120}appendStudioComposerQuoteAsText\(/)
  assert.match(panel, /const trigger = composerReferencesDeliverable\s*\?\s*resolveStudioComposerReferenceTriggerAt\(/)
  // 97a76382a moved both queue gates into one admission rule
  // (canQueueAgentChatFollowUp); each must still hand it the reference notice,
  // and the rule must still refuse while that notice stands.
  assert.match(panel, /const canQueuePrompt = canQueueAgentChatFollowUp\(\{[^}]*blockingNotice: composerReferenceBlockingNotice \}\)/s)
  assert.match(panel, /const canQueueLivePrompt = canQueueAgentChatFollowUp\(\{[^}]*blockingNotice: composerReferenceBlockingNotice \}\)/s)
  const admissible = { hasWorkspace: true, isRunning: true, promptText: "follow-up", readOnlyReason: null, hasUploadingAttachments: false, blockingNotice: null }
  assert.equal(canQueueAgentChatFollowUp(admissible), true)
  assert.equal(canQueueAgentChatFollowUp({ ...admissible, blockingNotice: "references cannot be delivered" }), false,
    "a follow-up carrying a reference nothing can take is not queued")
  // d85700b9f (owner backlog item 2): the + menu holds only files, folder and
  // slash commands, so the @ and # entries are not offered from it at all --
  // not even behind a handler that could open a trigger nothing can take.
  assert.doesNotMatch(panel, /onOpenReferenceTrigger/, "the panel hands the + menu no @ / # opener")
  const menu = read("app/studio/_components/CodevalancheStudioChatComposerAttachments.tsx")
  assert.doesNotMatch(menu, /onOpenReferenceTrigger|studio\.core\.mentionAnAttachment|studio\.core\.referenceAFile|<AtSign\b|<Hash\b/,
    "the + menu offers no @ or # entry")
})
