/**
 * The .tsx half of the wiring.
 *
 * These surfaces cannot be imported under --experimental-strip-types (JSX), so
 * the assertions below are source-level, in the same idiom the repo already
 * uses for chat-surface pins. They are deliberately narrow: each one names the
 * MODEL call that must exist at that seam, so deleting a call site turns a test
 * red instead of quietly returning the composer to hand-rolled logic.
 *
 * Everything these tests claim about the RENDERED result is unverified: the app
 * was not run in this lane.
 */
import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import path from "node:path"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"

const COMPONENTS = path.join(process.cwd(), "app", "studio", "_components")

/** Line endings are normalized: these files are checked out CRLF on Windows. */
function readSource(file: string) {
  return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n")
}

function read(file: string) {
  return file === "CodevalancheStudioChatPanel.tsx"
    ? readCodevalancheStudioChatPanelSource()
    : readSource(path.join(COMPONENTS, file))
}

test("the composer paste path is the paste model, and the bytes ride beside the card", () => {
  const panel = read("CodevalancheStudioChatPanel.tsx")

  assert.match(panel, /decideStudioComposerPaste\(\{/)
  assert.match(panel, /handle: buildStudioComposerPasteHandle\(\)/)
  assert.match(panel, /pasteDecision\.kind !== "collapsed-card"/)
  assert.match(panel, /const pastedText = pasteDecision\.fullText/)
  assert.match(panel, /new File\(\[pastedText\], pasteDecision\.card\.fileName/)
  // The card object must not be what carries the clipboard content.
  assert.doesNotMatch(panel, /pasteDecision\.card\.(content|text|fullText)/)
})

test("toolbar triggers and menu picks go through the trigger model", () => {
  const panel = read("CodevalancheStudioChatPanel.tsx")
  const attachments = read("CodevalancheStudioChatComposerAttachments.tsx")

  assert.match(panel, /function insertComposerTrigger\(trigger: StudioComposerTrigger\)/)
  assert.match(panel, /insertStudioComposerTrigger\(\{/)
  // The add-menu entry still reaches the trigger model and nothing else. The
  // D25 affordance guard now sits between the brace and the insertion, so the
  // pin names BOTH halves in order rather than requiring them to be adjacent:
  // nothing may type the "/" sigil when the menu behind it cannot open, and
  // when it can, the sigil still goes through insertComposerTrigger.
  assert.match(
    panel,
    /function openSlashCommandMenuFromAddMenu\(\)\s*\{[\s\S]{0,240}?slashCommandAffordance\.state !== "enabled"\) return\s*\n\s*insertComposerTrigger\("\/"\)\s*\n\s*\}/,
  )
  assert.match(panel, /replaceStudioComposerTriggerToken\(\{/)
  // The token finder is still the panel's rule; it now reaches it through the
  // open/close resolver instead of calling it directly for the close half only.
  assert.match(panel, /resolveStudioComposerReferenceTriggerAt\(textarea\.value, textarea\.selectionStart\)/)
  // The hand-rolled sigil insertion this replaced must not come back.
  assert.doesNotMatch(panel, /const needsSpace = before\.length > 0/)
  // d85700b9f (owner backlog item 2): the + menu offers files, a folder and slash
  // commands only; @ and # are typed, and the typed-trigger gate below still applies.
  assert.doesNotMatch(attachments, /onOpenReferenceTrigger\?\.\("@"\)/)
  assert.doesNotMatch(attachments, /onOpenReferenceTrigger\?\.\("#"\)/)
})

test("typing a reference sigil opens the menu, on the SAME rule that closes it", () => {
  const panel = read("CodevalancheStudioChatPanel.tsx")

  // The open side has to run off the textarea sync, which is what every typing,
  // click and caret-move path already calls. Without this call the menu is
  // reachable only from the + button.
  assert.match(panel, /setSlashCommandTrigger\(nextTrigger\)\n\s*syncComposerTriggerMenuFromTextarea\(textarea\)/)
  assert.match(
    panel,
    /function syncComposerTriggerMenuFromTextarea\(textarea: HTMLTextAreaElement\) \{[\s\S]{0,200}resolveStudioComposerReferenceTriggerAt\(/,
  )
  // ONE resolver call decides both directions. A second, independent open rule
  // (a bare `=== "@"` keystroke test) is exactly what this forbids.
  assert.doesNotMatch(panel, /event\.key === "@"/)
  assert.doesNotMatch(panel, /event\.key === "#"/)
  // An explicit dismissal is remembered against its token, or Escape would be
  // undone by the next keystroke inside the same token.
  assert.match(panel, /function dismissComposerTriggerMenu\(\)/)
  assert.match(panel, /buildStudioComposerTriggerTokenKey\(/)
})

test("dropped large text goes through the paste model, not around it", () => {
  const panel = read("CodevalancheStudioChatPanel.tsx")

  // ONE ingest function, both doors. If drop grew its own copy of the decision
  // there would be two thresholds to drift apart.
  assert.match(panel, /function ingestComposerLargeText\(text: string, consumeEvent: \(\) => void\)/)
  assert.match(
    panel,
    /ingestComposerLargeText\(event\.clipboardData\.getData\("text\/plain"\), \(\) => event\.preventDefault\(\)\)/,
  )
  assert.match(panel, /const droppedText = event\.dataTransfer\.getData\("text\/plain"\)/)
  assert.match(panel, /if \(ingestComposerLargeText\(droppedText, \(\) => event\.preventDefault\(\)\)\) return/)
  // A drop only fires on the container when the dragover allowed it.
  assert.match(panel, /Array\.from\(event\.dataTransfer\.types\)\.includes\("text\/plain"\)/)
  // Small text dropped off the textarea must not be swallowed.
  assert.match(read("useComposerTextInsertion.ts"), /buildStudioLargePasteRecoveryPrompt\(currentPrompt, droppedText\)/)
  // The drop path must not re-derive the threshold.
  assert.doesNotMatch(panel, /droppedText\.length\s*[<>]/)
})

test("reference chips are labelled by the reference model", () => {
  const attachments = read("CodevalancheStudioChatComposerAttachments.tsx")
  const panel = read("CodevalancheStudioChatPanel.tsx")

  assert.match(attachments, /formatStudioComposerReferenceChipLabel\(chip\.reference\)/)
  assert.match(attachments, /data-reference-stale=/)
  assert.match(panel, /<CodevalancheStudioComposerReferenceChips/)
  assert.match(panel, /readStudioComposerReferences\(composerReferences, composerQuoteSources\)/)
  assert.match(read("codevalancheStudioComposerReferences.ts"), /revalidateStudioComposerQuoteReferences\(\[answer\.reference\], sources\)/)
  assert.match(panel, /formatStudioComposerReferenceRefusalNotice\(composerReferenceRefusals\)/)
})

test("a text selection in an assistant message becomes a typed quote, re-checked as it streams", () => {
  const body = read("CodevalancheStudioChatMessageBody.tsx")

  assert.match(body, /resolveStudioComposerQuoteSelectionOffsets\(input\.body, selectedText/)
  assert.match(body, /buildStudioComposerQuoteReference\(/)
  assert.match(body, /isStudioComposerQuoteStillAccurate\(pendingQuote/)
  // The armed quote is only offered while it still matches its source.
  assert.match(body, /pendingQuote && pendingQuoteIsAccurate \?/)
  assert.match(body, /onQuoteSelection\?: \(reference: StudioComposerQuoteReference\) => void/)
})

test("the follow-up badge is the queue model's label, not local arithmetic", () => {
  const panels = read("CodevalancheStudioChatCoordinationPanels.tsx")

  // `listedPrompts`: the rows drawn. A message the harness has picked up
  // (Sending / Sent) is the conversation's and is not listed, so the badge
  // counts exactly the rows on screen (#159, owner 12 Oct 2026); only the
  // rows still waiting (`pendingPrompts`) are discardable.
  assert.match(panels, /const listedPrompts = (?:listRows \? )?selectStudioComposerFollowUpListedRows\(queuedPrompts\)/)
  assert.match(panels, /describeStudioComposerFollowUpQueue\(listedPrompts, \{/)
  assert.match(panels, /\{listedPrompts\.map\(/)
  assert.match(panels, /\{followUpQueue\.label\}/)
  assert.match(panels, /cancelAllStudioComposerFollowUps\(pendingPrompts\)\.cancelled/)
  assert.doesNotMatch(panels, /\{queuedPrompts\.length\}\/\{STUDIO_CHAT_QUEUED_PROMPT_LIMIT\} queued follow-ups/)
})

test("the queue cap stays a one-way import so the constant cannot land in a TDZ", () => {
  const ops = readSource(path.join(COMPONENTS, "containers", "agentChatQueuedPromptOperations.ts"))
  const model = read("codevalancheStudioComposerFollowUpQueueModel.ts")

  assert.match(model, /import \{ STUDIO_CHAT_QUEUED_PROMPT_LIMIT \} from "\.\/containers\/agentChatQueuedPromptOperations\.ts"/)
  assert.doesNotMatch(ops, /^import .*codevalancheStudioComposerFollowUpQueueModel/m)
})

/**
 * The model control must never render as a bare chevron.
 *
 * `chatModelTriggerLabel` had three fallbacks — "Loading...", the selected id,
 * and "No model available" — and no answer for the state a FIRST RUN actually
 * lands in: a model list exists (the degraded `[auto]` fallback the models
 * route returns without an API key) while nothing is selected yet, so
 * `selectedChatModelId` is the empty string. The `hasAvailableChatModels`
 * branch handed that empty string straight through, and the composer painted a
 * chevron with no name beside it — the control did not look like a model
 * picker at all, and its aria-label announced "Select AI model: " with nothing
 * after the colon.
 *
 * Pinned at the source, because this label is computed in a hook the JSX lanes
 * cannot import.
 */
test("the model trigger label has a fallback for the no-selection first run", () => {
  const controller = readSource(
    path.join(COMPONENTS, "containers", "useStudioComposerController.ts"),
  )

  // The unselected fallback lives once, in the short label, and the trigger
  // label reuses it. Spelling the chain twice is how the two drifted apart in
  // the first place.
  assert.doesNotMatch(
    controller,
    /\?\s*input\.chat\.selectedChatModelId\s*\n\s*:/,
    "a bare unselected id is the empty string, which renders a nameless chevron",
  )
  // Owner 20 Oct 2026 (PR #23): an unlisted saved id is written as a name first;
  // an empty id still yields "" there and falls through to the named fallback.
  assert.match(
    controller,
    // Connections: a captured Automatic run choice has no model id, so the id is optional here.
    /const unlistedChatModelName = input\.chat\.selectedChatModelId\?\.trim\(\)\s*\?\s*formatCodevalancheStudioModelIdAsName\(input\.chat\.selectedChatModelId\)\s*:\s*""/,
    "an empty id must yield no name",
  )
  assert.match(
    controller,
    /unlistedChatModelName \|\| unselectedChatModelLabel/,
    "the empty id must fall through to a named fallback",
  )

  const label = controller.match(/const chatModelTriggerLabel =[\s\S]*?\n {2}const chatModelTriggerTitle/)
  assert.ok(label, "chatModelTriggerLabel must still be computed in this hook")
  assert.match(
    label[0],
    /:\s*selectedChatModelShortLabel\s*$/mu,
    "the trigger label must reuse the short label's fallback rather than restate it",
  )
})
