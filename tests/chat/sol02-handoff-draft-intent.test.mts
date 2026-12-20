import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import { execFileSync } from "node:child_process"
import test from "node:test"
import ts from "typescript"
import * as composerContentIntent from "../../app/studio/_components/containers/studioComposerContentIntent.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../lib/agent/codevalancheAgentRunSelection.ts"

function fixture() {
  const file = "app/studio/_components/containers/useStudioComposerDraft.ts"
  const text = process.env.SOL02_DRAFT_BASELINE ? execFileSync("git", ["show", "2a7ca0e2fd74157f658cd6b50a37530c04b11627:" + file], { encoding: "utf8" }) : fs.readFileSync(file, "utf8")
  const ast = ts.createSourceFile("hook.ts", text, ts.ScriptTarget.Latest, true)
  const functions = ast.statements.filter(node => ts.isFunctionDeclaration(node) &&
    ["afterPendingAdmissionDraftEdit", "clearAdmittedRetryAfterSelectionEdit", "useStudioComposerDraft"].includes(node.name?.text ?? ""))
  const cells: any[] = []; let cursor = 0
  const bindings = {
    ...composerContentIntent,
    exports: {},
    useRef: (initial: any) => cells[cursor++] ??= { current: initial },
    readStoredComposerDraftState: () => null,
    stampStudioComposerDraftClear: (value: any) => value,
    buildStudioChatComposerDraft: (value: any) => ({ id: "draft", createdAt: "now", ...value }),
    patchStudioChatComposerDraft: ({ draft, patch }: any) => ({ ...draft, ...patch }),
    buildCodevalancheWorkspaceRevisionToken: () => "revision", buildStudioChatAttachmentBatchId: () => "batch",
    writeStoredComposerDraftState() {}, mirrorComposerDraftToDurableStore() {},
    normalizeWorkspaceRevisionToken: (value: any) => value,
    // Connections: the hook stores run drafts (a draft may carry the captured Automatic choice instead of a model id).
    readStoredComposerRunDraftState: () => null,
    writeStoredComposerRunDraftState() {},
    buildStudioChatComposerRunDraft: (value: any) => ({ id: "draft", createdAt: "now", ...value }),
    patchStudioChatComposerRunDraft: ({ draft, patch }: any) => ({ ...draft, ...patch }),
    isCodevalancheAgentDefaultRunChoice,
  }
  const compiled = ts.transpileModule(functions.map(node => node.getText(ast)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const hook = new Function(...Object.keys(bindings), compiled + ";return useStudioComposerDraft")(...Object.values(bindings))
  return { render: (conversationId: string) => { cursor = 0; return hook({ storageSubject: { tenantId: "tenant", userId: "user" }, workspaceId: "ws", conversationId, selectedWorkspace: { id: "ws" }, workspaceRevisionRef: { current: "revision" }, getDraftInputs: () => ({ body: "same text", attachments: [], attachmentBatchId: "batch", modelId: "model", mode: "write" }) }) } }
}
const capture = (handle: any) => (handle.captureComposerDraftSubmissionState ?? handle.captureComposerDraftHydrationState)()
test("Sol02 CVX005 draft intent: navigation and B edits do not invalidate untouched A", () => {
  const h = fixture(), a = h.render("A"), ticket = capture(a), b = h.render("B")
  b.patchActiveComposerDraft({ body: "new B" })
  assert.equal(ticket.isContentCurrent(), true)
})
test("Sol02 CVX005 draft intent: A->B->A same-text new intent invalidates old A", () => {
  const h = fixture(), a = h.render("A"), ticket = capture(a)
  h.render("B"); const back = h.render("A")
  back.patchActiveComposerDraft({ body: "same text" })
  assert.equal(ticket.isContentCurrent(), false)
})
test("Sol02 CVX005 draft intent: retained A mutation while B renders belongs only to A", () => {
  const h = fixture(), a = h.render("A"), aTicket = capture(a), b = h.render("B"), bTicket = capture(b)
  a.patchActiveComposerDraft({ body: "changed A" })
  assert.equal(aTicket.isContentCurrent(), false)
  assert.equal(bTicket.isContentCurrent(), true)
})
