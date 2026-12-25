/**
 * Where a composer reference LIVES, and when it stops living there.
 *
 * The four things this file defends, each of which was broken before:
 *   1. a reference reaches the DURABLE draft (it used to be panel-local state,
 *      which is why a reload threw it away and the submit path never saw it),
 *   2. a text selection in a message becomes a reference chip,
 *   3. the chips are empty after a send,
 *   4. the chips are empty after a conversation switch - the privacy edge,
 *      because a quote taken in one thread rode into the next message.
 *
 * The reducer half is exercised for real. The .tsx half (panel, container) is
 * pinned at the source level, in the repo's existing idiom, because JSX cannot
 * be imported under --experimental-strip-types. Nothing here claims what a user
 * SEES: the app was not run in this lane.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"
import fs from "node:fs"
import path from "node:path"

import { createInitialStudioState, studioReducer } from "../../app/studio/_state/studioReducer.ts"
import {
  buildStudioChatComposerDraft,
  normalizeStoredComposerDraft,
  serializeComposerDraftForStorage,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import {
  formatStudioComposerReference,
  readStudioComposerReferenceSpellings,
  resolveStudioComposerReferences,
} from "../../app/studio/_components/codevalancheStudioComposerReferenceModel.ts"
import {
  buildStudioComposerQuoteReference,
  resolveStudioComposerQuoteSelectionOffsets,
} from "../../app/studio/_components/codevalancheStudioComposerQuoteModel.ts"
// Lot E — E1 (R2 Phase 0): container slices found through the syntax tree.
import { sliceSourceFunction, sliceSourceStatementsFrom } from "../helpers/agentChatContainerSources.mts"

const COMPONENTS = path.join(process.cwd(), "app", "studio", "_components")

function read(...segments: string[]) {
  return fs.readFileSync(path.join(COMPONENTS, ...segments), "utf8").replace(/\r\n/g, "\n")
}

const FILE_SPELLING = formatStudioComposerReference({
  kind: "file",
  path: "src/router.ts",
  lines: { start: 10, end: 24 },
})

// -------------------------------------------------- 1. the draft is the home

test("composer references live in chat state and start empty", () => {
  const state = createInitialStudioState({})
  assert.deepEqual(state.chat.composerReferences, [])
})

test("setting references replaces the set and never aliases the caller's array", () => {
  const state = createInitialStudioState({})
  const caller = [FILE_SPELLING]
  const next = studioReducer(state, { type: "chat/setComposerReferences", references: caller })

  assert.deepEqual(next.chat.composerReferences, [FILE_SPELLING])
  caller.push("thread://abc")
  assert.deepEqual(
    next.chat.composerReferences,
    [FILE_SPELLING],
    "state must hold its own copy, or a later mutation edits the store invisibly",
  )
})

test("a reference added in the composer survives a durable draft round trip", () => {
  // This is the seam that was missing: panel state -> draft -> storage -> back.
  const draft = buildStudioChatComposerDraft({
    body: "Look at this",
    attachments: [],
    attachmentBatchId: "cab_1",
    workspaceRevision: "rev-1",
    modelId: "codex:gpt-5.5",
    reasoningEffort: null,
    mode: "chat",
    references: [FILE_SPELLING],
  })
  const restored = normalizeStoredComposerDraft(
    JSON.parse(JSON.stringify(serializeComposerDraftForStorage(draft))),
    "rev-1",
  )
  assert.ok(restored)
  assert.deepEqual(readStudioComposerReferenceSpellings(restored), [FILE_SPELLING])

  // And the restored spellings feed the reducer without a translation step.
  const hydrated = studioReducer(createInitialStudioState({}), {
    type: "chat/setComposerReferences",
    references: readStudioComposerReferenceSpellings(restored),
  })
  assert.deepEqual(hydrated.chat.composerReferences, [FILE_SPELLING])
  assert.equal(resolveStudioComposerReferences(hydrated.chat.composerReferences).ok, true)
})

test("the container writes a composer reference change THROUGH to the durable draft", () => {
  const container = [
    read("containers", "useAgentChatDelivery.ts"),
    read("containers", "AgentChatContainer.tsx"),
  ].join("\n")
  // Lot E — E1 (R2 Phase 0): the function itself, found by name, instead of a
  // fixed 400-character window from its first line.
  const handler = sliceSourceFunction(container, "handleChangeComposerReferences")

  assert.match(handler, /dispatch\(\{ type: "chat\/setComposerReferences", references \}\)/)
  assert.match(
    handler,
    /patchActiveComposerDraft\(\{ references \}\)/,
    "a reference that does not reach the draft is a render-scoped decoration",
  )
  // The panel is a renderer of this state, not its owner.
  // The harness may stand in front of it for a fabricated case; `chat` stays
  // the only real source, which is what this pins.
  assert.ok(
    container.includes("composerReferences={uiStateOverride?.composerReferences ?? chat.composerReferences}"),
    "the panel must read composer references from chat state",
  )
  assert.match(container, /onChangeComposerReferences=\{handleChangeComposerReferences\}/)
  const panel = readCodevalancheStudioChatPanelSource()
  assert.match(panel, /const composerReferences = input\.composerReferences/)
  assert.doesNotMatch(
    panel,
    /useState<string\[\]>\(\[\]\)/,
    "panel-local reference state is exactly the defect this replaced",
  )
})

// ------------------------------------------- 2. a selection becomes a chip

test("a text selection in a message becomes a reference the composer can hold", () => {
  const body = "The router picks the cheapest model for the job."
  const offsets = resolveStudioComposerQuoteSelectionOffsets(body, "cheapest model")
  assert.ok(offsets)
  const built = buildStudioComposerQuoteReference(
    { messageId: "msg_7", role: "assistant", text: body },
    offsets,
  )
  assert.equal(built.ok, true)
  if (!built.ok) return

  // The chip is the canonical spelling, and it resolves back to the quote.
  const spelling = formatStudioComposerReference(built.reference)
  const state = studioReducer(createInitialStudioState({}), {
    type: "chat/setComposerReferences",
    references: [spelling],
  })
  const resolved = resolveStudioComposerReferences(state.chat.composerReferences)
  assert.equal(resolved.ok, true)
  if (!resolved.ok) return
  assert.equal(resolved.references.length, 1)
  assert.equal(resolved.references[0].kind, "quote")
  assert.deepEqual(resolved.references[0], built.reference)
})

test("the quote path is wired end to end: body -> timeline -> panel -> reference", () => {
  const messageBody = read("CodevalancheStudioChatMessageBody.tsx")
  const panel = readCodevalancheStudioChatPanelSource()

  // The message body already builds the typed quote and offers it.
  assert.match(messageBody, /onQuoteSelection\?: \(reference: StudioComposerQuoteReference\) => void/)
  // The panel is the composer end of the same wire. Prop names are the
  // cross-lane contract with the timeline owner and must not drift.
  assert.match(panel, /function handleQuoteSelection\(reference: StudioComposerQuoteReference\)/)
  assert.match(panel, /addComposerReference\(reference\)/)
  const chatMessageOpenings = panel.split("<ChatMessage\n").length - 1
  const forwardedQuoteHandlers = panel.split("onQuoteSelection={handleQuoteSelection}").length - 1
  const forwardedSurfaceIds = panel.split("surfaceId={chatTranscriptSurfaceId}").length - 1
  assert.equal(chatMessageOpenings > 0, true)
  assert.equal(
    forwardedQuoteHandlers,
    chatMessageOpenings,
    "every rendered transcript message must be able to produce a quote",
  )
  assert.equal(
    forwardedSurfaceIds,
    chatMessageOpenings,
    "every rendered transcript message must name its surface, or two panes emit one anchor id",
  )
})

// ------------------------------------- 3+4. chips do not outlive their turn

test("CLEAR ON SWITCH: a conversation switch replaces the reference set with the incoming draft's", () => {
  const draftContinuity = read("containers", "useAgentChatDraftContinuity.ts")
  // Lot E — E1 (R2 Phase 0): from `const activeDraft =` to the end of the
  // restore effect it sits in, through the syntax tree, instead of a fixed
  // 900-character window.
  const hydration = sliceSourceStatementsFrom(draftContinuity, "const activeDraft = ")

  // A message on its way to its own conversation (`leaving`) is not shown a second time here, nor are its references.
  assert.match(hydration, /const shownBody = leaving \? "" : activeDraft\.body\n\s*dispatch\(\{ type: "chat\/setPrompt", prompt: shownBody \}\)/)
  assert.match(
    hydration,
    /type: "chat\/setComposerReferences",\n\s*references: leaving \? \[\] : readStudioComposerReferenceSpellings\(activeDraft\),/,
    "without this, the previous conversation's quotes ride into the next message",
  )
})

test("CLEAR ON SWITCH, behaviourally: hydrating from a reference-free draft empties the chips", () => {
  const withReferences = studioReducer(createInitialStudioState({}), {
    type: "chat/setComposerReferences",
    references: [FILE_SPELLING],
  })
  assert.deepEqual(withReferences.chat.composerReferences, [FILE_SPELLING])

  // The incoming conversation's draft has no references field at all - the
  // overwhelmingly common case, and the one that used to leak.
  const incomingDraft = { body: "A different conversation" }
  const switched = studioReducer(withReferences, {
    type: "chat/setComposerReferences",
    references: readStudioComposerReferenceSpellings(incomingDraft),
  })
  assert.deepEqual(switched.chat.composerReferences, [])
})

test("CLEAR ON SEND: the container clears both chat state and the stored draft", () => {
  const container = [
    read("containers", "useAgentChatDelivery.ts"),
    read("containers", "AgentChatContainer.tsx"),
  ].join("\n")
  // Lot E — E1 (R2 Phase 0): the function itself, found by name, instead of a
  // fixed 700-character window from its first line.
  const clear = sliceSourceFunction(container, "clearComposerReferencesForConversation")

  assert.match(clear, /type: "chat\/setComposerReferences",\n\s*references: \[\],/)
  assert.match(clear, /patchActiveComposerDraft\(\{ references: \[\] \}\)/)
  assert.match(
    clear,
    /patchStoredComposerDraft\(conversationId, \{ references: \[\] \}\)/,
    "a send from a background conversation must clear THAT conversation's draft",
  )
})

test("a visible blocking reference notice disables both button and Enter submit", () => {
  const panel = readCodevalancheStudioChatPanelSource()
  // ONE gate since audit #20: the button reads React state and Enter reads the
  // textarea's live value, through the same rule. The claim this test has
  // always made — the notice disables BOTH — is now made by showing that both
  // go through the one function, and that the function is handed the notice.
  const sharedGate = panel.slice(
    panel.indexOf("function canSubmitComposerPrompt("),
    panel.indexOf("const canQueuePrompt ="),
  )
  const buttonGate = panel.slice(panel.indexOf("const canSubmitPrompt ="), panel.indexOf("const canQueuePrompt ="))
  const enterGate = panel.slice(panel.indexOf("const canSubmitLivePrompt ="), panel.indexOf("const canQueueLivePrompt ="))

  assert.match(sharedGate, /blockingNotice: composerReferenceBlockingNotice/)
  assert.match(buttonGate, /canSubmitComposerPrompt\(input\.agentPrompt\)/)
  assert.match(enterGate, /canSubmitComposerPrompt\(livePrompt\)/)
  assert.doesNotMatch(enterGate, /composerModeAvailability/, "the retired mode gate must not be recreated")
})

test("a queued follow-up carries its own references and leaves the composer empty", () => {
  const controller = read("containers", "useStudioComposerController.ts")

  assert.match(controller, /references: input\.chat\.composerReferences,/)
  assert.match(controller, /input\.dispatch\(\{ type: "chat\/setComposerReferences", references: \[\] \}\)/)
  // Steering the row back into the composer restores ITS references, not the
  // ones that happen to be there now.
  assert.match(controller, /references: queuedPrompt\.references \?\? \[\]/)
})

test("DEDUPE: a duplicate follow-up is refused and the composer is NOT cleared", () => {
  const controller = read("containers", "useStudioComposerController.ts")
  const dedupeIndex = controller.indexOf("const dedupe = enqueueStudioComposerFollowUp<")
  assert.notEqual(dedupeIndex, -1, "the queue path must ask the model before appending")
  const refusalIndex = controller.indexOf(`if (dedupe.status === "duplicate") {`, dedupeIndex)
  assert.notEqual(refusalIndex, -1)
  const enqueueIndex = controller.indexOf("runStudioQueuedPromptEnqueue({", dedupeIndex)
  assert.notEqual(enqueueIndex, -1)
  assert.equal(
    refusalIndex < enqueueIndex,
    true,
    "the duplicate check must return before anything enqueues or clears the composer",
  )
  // The refusal branch itself: it may report, and it must return. It may not
  // clear anything - clearing on a duplicate eats the keystroke and fakes
  // acceptance, which is exactly why the previous lane declined to force it.
  const refusalBlock = controller.slice(
    refusalIndex,
    controller.indexOf("\n      }", refusalIndex),
  )
  assert.match(refusalBlock, /input\.setError\(/)
  assert.match(refusalBlock, /\n\s*return$/)
  assert.doesNotMatch(
    refusalBlock,
    /chat\/setPrompt|patchActiveComposerDraft|setComposerReferences|setPendingAttachments/,
    "clearing the composer on a duplicate eats the keystroke and fakes acceptance",
  )
})
