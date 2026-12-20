import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import { execFileSync } from "node:child_process"
import test from "node:test"
import ts from "typescript"
import { captureAgentChatAttachmentSnapshot } from "../../app/studio/_components/containers/agentChatAttachmentSnapshot.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../lib/agent/codevalancheAgentRunSelection.ts"

function build(input: any) {
  const file = "app/studio/_components/containers/agentChatSubmitDraftPlan.ts"
  const source = process.env.SOL02_ATTACH_BASELINE ? execFileSync("git", ["show", "2a7ca0e2fd74157f658cd6b50a37530c04b11627:" + file], { encoding: "utf8" }) : fs.readFileSync(file, "utf8")
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const statements = ast.statements.filter(node => ts.isFunctionDeclaration(node)).map(node => node.getText(ast)).join("\n")
  const code = ts.transpileModule(statements, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const bindings = { exports: {}, captureAgentChatAttachmentSnapshot, supportsStudioChatAttachmentsModel: () => true, agentChatModelChoiceBindsSelection: () => true, isCodevalancheAgentDefaultRunChoice }
  return new Function(...Object.keys(bindings), code + ";return buildAgentChatSubmitDraftPlan")(...Object.values(bindings))(input)
}
for (const kind of ["image", "document"] as const) test("Sol02 CVX006 UI draft keeps captured " + kind + " refs with empty text after picker mutation", () => {
  const file = { localId: "local", id: "accepted_ref", batchId: "accepted_batch", fileName: "input", mimeType: kind === "image" ? "image/png" : "text/plain", sizeBytes: 4, kind, status: "ready" }
  const chat = { agentPrompt: "", attachmentBatchId: "accepted_batch", pendingChatAttachments: [file], isRunningAgent: false, selectedChatModelId: "model", chatModelOptions: [] }
  const plan = build({ chat, desktopModeEnabled: true, buildDraftId: () => "draft", now: () => "2026-10-15T00:00:00.000Z", conversationId: "conversation", selectedChatModel: { id: "model", modelChoice: { driverId: "codex", connectionId: "account", modelId: "model", harnessId: "codex" } }, selectedChatModelIntelligence: null })
  assert.equal(plan.kind, "ready")
  file.id = "new_ref"; file.batchId = "new_batch"; chat.selectedChatModelId = "new-model"; chat.pendingChatAttachments.length = 0
  assert.equal(plan.draft.body, "")
  assert.equal(plan.draft.attachments.length, 1)
  assert.equal(plan.draft.attachments[0].id, "accepted_ref")
  assert.equal(plan.draft.attachments[0].batchId, "accepted_batch")
  assert.equal(plan.draft.attachmentBatchId, "accepted_batch")
  assert.equal(plan.draft.modelId, "model")
})
