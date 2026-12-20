import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { createRequire } from "node:module"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import {
  STUDIO_CHAT_ATTACHMENT_MAX_COUNT,
  isStudioChatTextOnlyLocalModelId,
  resolveStudioChatAttachmentCapabilityNotice,
  resolveStudioChatEffectiveAttachmentCapabilityNotice,
} from "../../app/studio/_components/containers/studioChatAttachmentModel.ts"
import { resolveStudioChatAttachmentRejectionMessage } from "../../app/studio/_components/containers/studioChatAttachmentRejection.ts"
import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "../../lib/codevalanche/workspace/schemas/shared.ts"
import { translateCodevalancheStudio } from "../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * AgentChatContainer is a .tsx client module the node test runner cannot
 * import, so the exact declaration under test is sliced out of the source and
 * compiled on its own — the same technique the neighbouring attachment suite
 * uses for this function.
 */
async function loadSubmittedAttachmentBatchLifecycleDecision() {
  const sourcePath = path.resolve("app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")
  const source = await fs.readFile(sourcePath, "utf8")
  const sharedNodeModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES || path.resolve("node_modules")
  const requireFromShared = createRequire(path.join(sharedNodeModules, "package.json"))
  const ts = requireFromShared("typescript") as typeof import("typescript")
  const sourceFile = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declaration = sourceFile.statements.find((statement) =>
    ts.isFunctionDeclaration(statement)
    && statement.name?.text === "resolveAgentChatSubmittedAttachmentBatchLifecycle")
  assert.ok(declaration, "AgentChatContainer still owns the exact-batch lifecycle decision")
  const compiled = ts.transpileModule(declaration.getText(sourceFile), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const loaded = { exports: {} as Record<string, unknown> }
  Function("exports", "module", compiled)(loaded.exports, loaded)
  return loaded.exports.resolveAgentChatSubmittedAttachmentBatchLifecycle as (input: {
    outcome: "failed" | "settled"
    submittedBatchId: string
    submittedAttachments: Array<{ localId: string }>
    currentBatchId: string
    currentAttachments: Array<{ localId: string }>
    nextBatchId: string
  }) => { attachmentBatchId: string; attachments: Array<{ localId: string }> }
}

test("the composer cap is the storage cap, one source", () => {
  assert.equal(STUDIO_CHAT_ATTACHMENT_MAX_COUNT, CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT)
  assert.equal(STUDIO_CHAT_ATTACHMENT_MAX_COUNT, 12)
  assert.equal(
    resolveStudioChatAttachmentRejectionMessage({ unsupportedFiles: [], oversizedFiles: [], tooMany: true }),
    "You can attach up to 12 files.",
  )
})

test("a text-only local runtime is disclosed at attach time, and only for images", () => {
  for (const modelId of [
    "creator-local:deepseek-r1:14b",
    "lmstudio:qwen3-8b",
    "openai-compatible-local:whatever",
  ]) {
    assert.equal(isStudioChatTextOnlyLocalModelId(modelId), true, modelId)
    assert.equal(
      resolveStudioChatAttachmentCapabilityNotice({ selectedModelId: modelId, addedKinds: ["image"] }),
      "localModelCannotSeeImages",
    )
    // A document IS readable on a local runtime: it is inlined verbatim by
    // flattenLocalMultipartPrompt, so warning about it would be a lie.
    assert.equal(
      resolveStudioChatAttachmentCapabilityNotice({ selectedModelId: modelId, addedKinds: ["document"] }),
      null,
    )
  }
  for (const modelId of ["anthropic:claude-sonnet-5", "claude:claude-opus-4-6", "openai:gpt-5", null, ""]) {
    assert.equal(isStudioChatTextOnlyLocalModelId(modelId), false, String(modelId))
    assert.equal(
      resolveStudioChatAttachmentCapabilityNotice({ selectedModelId: modelId, addedKinds: ["image"] }),
      null,
    )
  }
})

// 14 Dec 2026 (1.1.84): Qwen4 was downloaded with its vision adapter and
// reads images, and the composer still warned that it cannot see them. The
// model row says `seesImages`; only a local model without it is warned about.
test("a local model with its vision adapter is never warned about images", () => {
  const modelId = "creator-local:ggml-org.qwen4-35b-a3b-gguf:q4_k_m"
  assert.equal(
    resolveStudioChatAttachmentCapabilityNotice({ selectedModelId: modelId, selectedModelSeesImages: true, addedKinds: ["image"] }),
    null,
  )
  assert.equal(
    resolveStudioChatAttachmentCapabilityNotice({ selectedModelId: modelId, selectedModelSeesImages: false, addedKinds: ["image"] }),
    "localModelCannotSeeImages",
  )
  for (const counts of [{ pendingImageCount: 1, annotationImageCount: 0 }, { pendingImageCount: 0, annotationImageCount: 1 }]) {
    assert.equal(
      resolveStudioChatEffectiveAttachmentCapabilityNotice({
        selectedModelId: "ggml-org.qwen4-35b-a3b-gguf:q4_k_m",
        selectedDriverId: "creator-local",
        selectedModelSeesImages: true,
        ...counts,
        explicitNotice: "localModelCannotSeeImages",
      }),
      null,
    )
  }
})

test("effective capability notice covers browser annotation image chips and reacts to model switches", () => {
  // Browser annotation screenshot chip (`[1 img]`) on local Qwen triggers the honest warning.
  assert.equal(
    resolveStudioChatEffectiveAttachmentCapabilityNotice({
      selectedModelId: "creator-local:ggml-org.qwen4-35b-a3b-gguf:q4_k_m",
      pendingImageCount: 0,
      annotationImageCount: 1,
      explicitNotice: null,
    }),
    "localModelCannotSeeImages",
  )
  // Switching from Claude to local Qwen with an already-attached image raises the warning even without re-attaching.
  assert.equal(
    resolveStudioChatEffectiveAttachmentCapabilityNotice({
      selectedModelId: "ggml-org.qwen4-35b-a3b-gguf:q4_k_m",
      selectedDriverId: "creator-local",
      pendingImageCount: 1,
      annotationImageCount: 0,
      explicitNotice: null,
    }),
    "localModelCannotSeeImages",
  )
  // Switching from local Qwen to a vision cloud model clears any stale warning immediately.
  assert.equal(
    resolveStudioChatEffectiveAttachmentCapabilityNotice({
      selectedModelId: "claude:claude-opus-5-5",
      selectedDriverId: "anthropic-cli",
      pendingImageCount: 1,
      annotationImageCount: 1,
      explicitNotice: "localModelCannotSeeImages",
    }),
    null,
  )
  // Dismissing hides the notice for that draft signature.
  assert.equal(
    resolveStudioChatEffectiveAttachmentCapabilityNotice({
      selectedModelId: "creator-local:ggml-org.qwen4-35b-a3b-gguf:q4_k_m",
      pendingImageCount: 0,
      annotationImageCount: 1,
      explicitNotice: null,
      dismissed: true,
    }),
    null,
  )
})

test("the disclosure is a localized key, not authored English at the call site", () => {
  const message = translateCodevalancheStudio("studio.core.attachmentLocalModelCannotSeeImages")
  assert.notEqual(message, "studio.core.attachmentLocalModelCannotSeeImages")
  assert.match(message, /image/i)
})

test("submit cleanup removes only the submitted files, never a queued follow-up's", async () => {
  const resolveAgentChatSubmittedAttachmentBatchLifecycle = await loadSubmittedAttachmentBatchLifecycleDecision()
  const submitted = [{ localId: "local_a" }, { localId: "local_b" }]
  // The user typed a follow-up into the SAME batch while the run started.
  const current = [...submitted, { localId: "local_queued" }]
  const settled = resolveAgentChatSubmittedAttachmentBatchLifecycle({
    outcome: "settled",
    submittedBatchId: "cab_1",
    submittedAttachments: submitted,
    currentBatchId: "cab_1",
    currentAttachments: current,
    nextBatchId: "cab_2",
  })
  assert.deepEqual(settled.attachments.map((attachment) => attachment.localId), ["local_queued"])
  // UPDATED 7 Oct 2026 (owner: files may be added while a run is going). The
  // follow-up's file was uploaded INTO cab_1, and the server resolves a run's
  // files only inside the batch it is sent with ("does not belong to this
  // prompt batch", workspaceChatAttachmentsCore.ts). Rotating to cab_2 while
  // keeping that file made the next send fail on its own attachment, so the
  // batch now rotates only once the composer holds nothing from it.
  assert.equal(settled.attachmentBatchId, "cab_1")
})

test("a follow-up that already rotated to its own batch keeps every file it holds", async () => {
  const resolveAgentChatSubmittedAttachmentBatchLifecycle = await loadSubmittedAttachmentBatchLifecycleDecision()
  const settled = resolveAgentChatSubmittedAttachmentBatchLifecycle({
    outcome: "settled",
    submittedBatchId: "cab_1",
    submittedAttachments: [{ localId: "local_a" }],
    currentBatchId: "cab_2",
    currentAttachments: [{ localId: "local_steer" }],
    nextBatchId: "cab_3",
  })
  assert.deepEqual(settled.attachments.map((attachment) => attachment.localId), ["local_steer"])
  assert.equal(settled.attachmentBatchId, "cab_2", "a rotated batch is never rotated again by cleanup")
})

test("a failed submit gives the files back instead of eating them", async () => {
  const resolveAgentChatSubmittedAttachmentBatchLifecycle = await loadSubmittedAttachmentBatchLifecycleDecision()
  const failed = resolveAgentChatSubmittedAttachmentBatchLifecycle({
    outcome: "failed",
    submittedBatchId: "cab_1",
    submittedAttachments: [{ localId: "local_a" }, { localId: "local_b" }],
    currentBatchId: "cab_1",
    currentAttachments: [{ localId: "local_b" }],
    nextBatchId: "cab_2",
  })
  assert.deepEqual(failed.attachments.map((attachment) => attachment.localId), ["local_a", "local_b"])
  assert.equal(failed.attachmentBatchId, "cab_1")
})
