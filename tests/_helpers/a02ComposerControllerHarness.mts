import "./codevalancheTestSandboxIsolate.mts"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import ts from "typescript"
import { registerRepositoryImportResolution } from "./sessionTestHelpers.mts"
registerRepositoryImportResolution()
const require = createRequire(import.meta.url)
const filename = path.resolve("app/studio/_components/containers/useStudioComposerController.ts")
const source = fs.readFileSync(filename, "utf8")
const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
let activeRefs: { cells: any[]; cursor: number }
const modules: Record<string, any> = { react: { ...require("react"), useRef: (initial: unknown) => {
  const index = activeRefs.cursor++
  return activeRefs.cells[index] ??= { current: initial }
} } }
for (const node of ast.statements) {
  if (!ts.isImportDeclaration(node) || node.importClause?.isTypeOnly) continue
  const specifier = (node.moduleSpecifier as ts.StringLiteral).text
  if (specifier === "react") continue
  if (specifier.includes("CodevalancheStudioModelPicker")) {
    const policy = await import("../../app/studio/_components/codevalancheChatModelPolicy.ts")
    modules[specifier] = { ...policy, getChatModelShortLabel: (value: unknown) => value, getChatModelTriggerShortLabel: (value: unknown) => value }
    continue
  }
  let resolved = specifier.startsWith("@/") ? path.resolve(specifier.slice(2)) : path.resolve(path.dirname(filename), specifier)
  if (!/\.[cm]?tsx?$/.test(resolved)) resolved += ".ts"
  modules[specifier] = await import(pathToFileURL(resolved).href)
}
const record = { exports: {} as any }
new Function("require", "module", "exports", "window", ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText)((name: string) => {
  if (!(name in modules)) throw Error("Unexpected controller dependency: " + name)
  return modules[name]
}, record, record.exports, { requestAnimationFrame: (callback: () => void) => { callback(); return 0 } })

/** Real controller/model/authority code; only hook storage and external UI ports
 * are synthetic. No alternative implementation of queue or edit behavior. */
export function composerFixture() {
  const state = { cells: [], cursor: 0 }
  const queued: any[] = [], edited: any[] = [], errors: unknown[] = [], feedback: unknown[] = []
  const model = { id: "codex:synthetic", label: "Synthetic", modelChoice: { driverId: "codex", connectionId: "synthetic-account", modelId: "synthetic", harnessId: "codex", harnessConnectionId: "synthetic-account" } }
  const chat: any = { agentPrompt: "ORIGINAL", selectedChatModelId: model.id, chatModelOptions: [model], chatModelsStatus: "live", composerReferences: [], pendingChatAttachments: [], attachmentBatchId: "batch", pendingPrompt: null, isRunningAgent: true, queuedPrompts: [] }
  const rows = {
    get current() { return chat.queuedPrompts },
    set current(prompts) { chat.queuedPrompts = prompts },
  }
  const input: any = {
    nativePermission: { contractId: "codex", value: "workspace", native: { permissions: "workspace" } },
    queueAuthority: { enqueue: async (draft: any) => { queued.push(structuredClone(draft)); return true }, editByPromptId: async (id: string, draft: any) => { edited.push({ id, draft: structuredClone(draft) }); return { ok: true } }, refresh: async () => {}, captureExpectation: () => null },
    chat, conversationId: "A", selectedWorkspaceId: "workspace", selectedChatModel: model,
    selectedChatModelReasoning: "medium", selectedChatModelIntelligence: "medium", setSelectedChatModelReasoning() {},
    readQueuedPrompts: () => rows.current, replaceQueuedPrompts: (prompts: any[]) => { rows.current = prompts }, chatInputRef: { current: null }, patchActiveComposerDraft() {},
    getActiveComposerDraftWorkspaceRevision: () => "revision-a", getLatestObservedWorkspaceRevision: () => "revision-a", applyQueuedPromptWorkspaceRevision() {},
    recordChatModelNotice() {}, setStudioFeedbackToast: (value: unknown) => feedback.push(value), setError: (value: unknown) => errors.push(value),
    dispatch(action: any) {
      if (action.type === "chat/setPrompt") chat.agentPrompt = action.prompt
      if (action.type === "chat/setPendingAttachments") chat.pendingChatAttachments = action.attachments
      if (action.type === "chat/setComposerReferences") chat.composerReferences = action.references
      if (action.type === "chat/setAttachmentBatchId") chat.attachmentBatchId = action.batchId
      if (action.type === "chat/removePendingAttachments") chat.pendingChatAttachments = chat.pendingChatAttachments.filter((file: any) => !action.localIds.includes(file.localId))
    },
  }
  const render = (renderInput = input) => { activeRefs = state; state.cursor = 0; return record.exports.useStudioComposerController(renderInput) }
  return { input, chat, rows, queued, edited, errors, feedback, render }
}
export function readyFile(localId: string, extra: Record<string, unknown> = {}) {
  return { localId, id: "server-" + localId, batchId: "batch-" + localId, fileName: localId + ".txt", mimeType: "text/plain", sizeBytes: 6000, kind: "document", previewUrl: null, status: "ready", error: null, ...extra }
}
export function queuedRow(extra: Record<string, unknown> = {}) {
  return { id: "queue-A", conversationId: "A", body: "ORIGINAL", createdAt: "2026-10-15T00:00:00.000Z", workspaceRevision: "revision-a", modelId: "codex:synthetic", reasoningEffort: "medium", mode: "write", attachments: [], ...extra }
}
