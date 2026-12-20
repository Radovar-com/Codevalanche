import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import type { MaterializeAgentChatDraftConversationInput, materializeAgentChatDraftConversationForSubmit } from "../../app/studio/_components/containers/agentChatDraftConversationMaterialization.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const root = process.cwd()
const materializerFile = pathToFileURL(path.join(root, "app/studio/_components/containers/agentChatDraftConversationMaterialization.ts"))
const generatedFile = pathToFileURL(path.join(root, "lib/generated/contracts/workspace-routes/index.ts"))

async function observeCreate(
  create: typeof materializeAgentChatDraftConversationForSubmit,
  confirmation?: { workspaceId: string; permissionMode: string | null; expected?: string },
  refused = false,
) {
  const workspaceId = "workspace one/2"
  const conversationId = "draft-new"
  const draft: MaterializeAgentChatDraftConversationInput["draft"] = {
    id: "draft-first-send", conversationId, body: "First message", modelId: "fixture-model",
    reasoningEffort: "medium", mode: "write", attachments: [], createdAt: "2026-11-29T12:00:00.000Z",
    ...(confirmation ? { nativePermission: { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } } } : {}),
  }
  const requests: Array<{ url: string; method: string | undefined; contentType: string | null; body: unknown }> = []
  const errors: Array<string | null> = []
  const result = await create({
    draft,
    workspaceId,
    currentAttachmentBatchId: "batch",
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), method: init?.method, contentType: new Headers(init?.headers).get("Content-Type"), body: JSON.parse(String(init?.body)) })
      const conversation = confirmation
        ? { id: "created-task", workspaceId: confirmation.workspaceId, permissionMode: confirmation.permissionMode }
        : { id: "created-task" }
      return Response.json({ ok: true, conversation }, { status: 201 })
    },
    getActiveRunContext: () => ({ workspaceId, conversationId, conversationKey: `${workspaceId}:${conversationId}`, selectedPath: null, projectContext: null }),
    buildComposerDraftFromCurrentChat: () => ({ ...draft, attachments: [], attachmentBatchId: "batch", updatedAt: draft.createdAt }),
    writeStoredComposerDraftState() {},
    dispatchDraftConversationPromptCleared() {},
    patchActiveComposerDraft() {},
    clearDraftConversationComposerState() {},
    setError(message) { errors.push(message) },
  })
  if (refused) {
    // 13-ciorna: a create answered with another project's conversation is not this New task.
    assert.equal(result, null)
    assert.equal(errors.length, 1)
    assert.equal(requests.length, 1)
    return requests[0]
  }
  assert.deepEqual(errors, [])
  assert.equal(result?.runContext.conversationId, "created-task")
  assert.equal(result?.confirmedPermissionMode, confirmation?.expected)
  assert.equal(requests.length, 1)
  return requests[0]
}

test("first Send from New task carries its retry key on the native create request", async () => {
  const { materializeAgentChatDraftConversationForSubmit: create } = await import(materializerFile.href)
  assert.deepEqual(await observeCreate(create), {
    url: "/api/codevalanche/workspaces/workspace%20one%2F2/conversations",
    method: "POST",
    contentType: "application/json",
    body: { initialPrompt: "First message", idempotencyKey: "studio-send:draft-first-send", modelId: "fixture-model", reasoningEffort: "medium" },
  })
})

test("New-task receipt uses the Workspace summary and confirms only an exact grant", async () => {
  const { materializeAgentChatDraftConversationForSubmit: create } = await import(materializerFile.href)
  await observeCreate(create, { workspaceId: "workspace one/2", permissionMode: ":read-only", expected: ":read-only" })
  await observeCreate(create, { workspaceId: "other-project", permissionMode: ":read-only" }, true)
  await observeCreate(create, { workspaceId: "workspace one/2", permissionMode: null })

  const source = readFileSync(materializerFile, "utf8")
  assert.match(source, /conversation\?: Partial<Pick<CodevalancheWorkspaceConversationSummary,\s*"id" \| "workspaceId" \| "permissionMode">>/)
})

test("New-task materialization follows the generated route and method", async () => {
  const isolatedMaterializer = new URL(materializerFile)
  isolatedMaterializer.search = "generated-contract-probe"
  const generatedProbe = "data:text/javascript," + encodeURIComponent(
    "export function codevalancheCreateWorkspaceConversationRequest(id) { return { path: '/fixture/native-create/' + encodeURIComponent(id), method: 'PUT' } }",
  )
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolution = nextResolve(specifier, context)
      if (context.parentURL === isolatedMaterializer.href && resolution.url === generatedFile.href) {
        return { url: generatedProbe, shortCircuit: true }
      }
      return resolution
    },
  })
  try {
    const { materializeAgentChatDraftConversationForSubmit: create } = await import(isolatedMaterializer.href)
    const request = await observeCreate(create)
    assert.equal(request?.url, "/fixture/native-create/workspace%20one%2F2")
    assert.equal(request?.method, "PUT")
  } finally {
    hook.deregister()
  }
})
