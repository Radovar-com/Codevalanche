/**
 * ONE SUBMIT GATE.
 *
 * Audit 2026-09-11 #20: `canSubmitPrompt` was spelled twice inside
 * `CodevalancheStudioChatPanel` — once for the button and once for the Enter
 * key — and kept in step by hand. The two lists were identical on the day they
 * were measured and nothing held them there: a condition added to one half
 * would have made Enter and the send button disagree about the same draft,
 * which is exactly the defect the panel's own "ONE DOOR" comment was written
 * to prevent for the queue path.
 *
 * The list now lives in one pure function. These tests pin both halves of that:
 * the rule itself, and the panel spelling it exactly once.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"

import { canSubmitCodevalancheStudioComposerPrompt, hasCurrentCodevalancheStudioNativePermission } from "../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"

test("an invalid explicit native selection cannot silently send a different permission", () => {
  assert.equal(hasCurrentCodevalancheStudioNativePermission({ harnessId: "codex", permission: null, policyReady: true }), false)
  assert.equal(hasCurrentCodevalancheStudioNativePermission({ harnessId: "codex", permission: { contractId: "claude-code", value: "plan", native: { permissionMode: "plan" } }, policyReady: true }), false)
  assert.equal(hasCurrentCodevalancheStudioNativePermission({ harnessId: "codex", permission: { contractId: "codex", value: "codevalanche:harness-default", native: { permissions: "codevalanche:harness-default" } }, policyReady: false }), true)
})

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), "utf8")

const submittable = {
  promptText: "Explain this",
  readOnlyReason: null,
  hasWorkspace: true,
  hasRunnableModel: true,
  nativePermissionReady: true,
  isSubmittingPrompt: false,
  isRunningAgent: false,
  hasUploadingAttachments: false,
  hasReadyAttachment: false,
  blockingNotice: null,
} as const

test("a complete draft on a runnable model submits", () => {
  assert.equal(canSubmitCodevalancheStudioComposerPrompt(submittable), true)
})

test("every refusal in the list is honoured", () => {
  const refusals: Array<Partial<typeof submittable>> = [
    { readOnlyReason: "This conversation is archived." },
    { hasWorkspace: false },
    { hasRunnableModel: false },
    { nativePermissionReady: false },
    { isSubmittingPrompt: true },
    { isRunningAgent: true },
    { hasUploadingAttachments: true },
    { blockingNotice: "One reference couldn't be read, so nothing was sent." },
    { promptText: "   " },
  ]
  for (const refusal of refusals) {
    assert.equal(
      canSubmitCodevalancheStudioComposerPrompt({ ...submittable, ...refusal }),
      false,
      `${JSON.stringify(refusal)} must refuse the submit`,
    )
  }
})

test("a ready attachment stands in for an empty prompt, and an uploading one does not", () => {
  assert.equal(
    canSubmitCodevalancheStudioComposerPrompt({ ...submittable, promptText: "", hasReadyAttachment: true }),
    true,
  )
  assert.equal(
    canSubmitCodevalancheStudioComposerPrompt({
      ...submittable,
      promptText: "",
      hasReadyAttachment: true,
      hasUploadingAttachments: true,
    }),
    false,
  )
})

test("the chat panel keeps no second copy of the submit list", () => {
  const panel = read("app/studio/_components/CodevalancheStudioChatPanel.tsx")
  const tree = ts.createSourceFile("panel.tsx", panel, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let gate = ""
  let buttonGate = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "canSubmitComposerPrompt") gate = node.getText(tree)
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === "canSubmitPrompt") buttonGate = node.initializer?.getText(tree) ?? ""
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(gate, "the panel owns one adapter to the shared submit gate")
  const localCopies = gate.match(/!input\.isSubmittingPrompt\s*&&/g) ?? []
  assert.deepEqual(
    localCopies,
    [],
    "the submit conditions must be read from canSubmitCodevalancheStudioComposerPrompt, never re-spelled in the panel",
  )
  assert.equal(
    (gate.match(/canSubmitCodevalancheStudioComposerPrompt\(/g) ?? []).length === 1,
    true,
    "the panel must call the shared gate",
  )
  assert.equal(buttonGate, "canSubmitComposerPrompt(input.agentPrompt)", "the button reads the same adapter as live prompt admission")
})
