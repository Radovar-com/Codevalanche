/**
 * 1.1.37 (Maintainer, 8 Nov 2026: "no agent may have a limit on sending files and
 * images; it must work everywhere"). In the desktop app the composer offers
 * files and pictures for every model: Claude, Codex, Gemini, ZCode, Pi, Muse,
 * OpenCode, ACP agents, DeepSeek, local models and API-key models. Each route
 * delivers them its own way, and none refuses them.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { supportsStudioChatAttachmentsModel } from "../../app/studio/_components/containers/studioChatModelRouting.ts"
import { resolveCodevalancheStudioComposerAttachmentAffordance } from "../../app/studio/_components/codevalancheStudioChatPanelModel.ts"

const EVERY_AGENT = [
  "claude:claude-opus-5-5",
  "codex:gpt-5.5",
  "gemini:gemini-3.1-pro",
  "zai-plan:glm-5.2",
  "pi:native-a",
  "muse:native-a",
  "opencode:native-a",
  "acp:m2",
  "deepseek:deepseek-flash",
  "creator-local:gemma4:12b",
  "lmstudio:qwen3-4b",
  "openai-compatible-local:llama-3.2-3b",
  "anthropic:claude-3-5-haiku-latest",
  "openai:gpt-5.5",
  "zai:glm-5.2",
  "moonshot:kimi-k2",
  "grok:grok-4",
]

test("in the desktop app every agent and model is offered files and pictures", () => {
  for (const modelId of EVERY_AGENT) {
    const allows = supportsStudioChatAttachmentsModel(modelId, { desktopModeEnabled: true })
    assert.equal(allows, true, `${modelId} must take attachments`)
    const affordance = resolveCodevalancheStudioComposerAttachmentAffordance({
      hasSelectedWorkspace: true,
      hasSelectedModel: true,
      modelSupportsAttachments: allows,
    })
    assert.deepEqual(affordance, { enabled: true, disabledReason: null }, `${modelId} shows the attach button`)
  }
})

test("Desktop captures accepted attachments in Rust and gives pictures as files without vision", async () => {
  const { readFileSync } = await import("node:fs")
  const root = new URL("../../", import.meta.url)
  const read = (file: string) => readFileSync(new URL(file, root), "utf8")
  const capture = read("desktop/native/rust/codevalanche-agent-runtime/src/http/metadata/attachments.rs")
  const runtime = read("desktop/native/rust/codevalanche-agent-runtime/src/runtime/accepted_material.rs")
  const client = read("lib/agent/codevalancheAcceptedAttachmentSnapshot.ts")

  assert.match(capture, /pub fn capture_snapshot\(/u)
  assert.match(runtime, /attachments::capture_snapshot\(&snapshot_scope, &selected, &NativeAttachmentIntegrity\)/u)
  assert.match(runtime, /if self\.sees_images \{ output \} else \{ super::native_plans::paths::as_files\(output\) \}/u)
  assert.doesNotMatch(runtime, /attachment_image_modality_unsupported/u)
  assert.match(client, /export type AcceptedAttachmentReference\b/u)
  assert.match(client, /export type AcceptedAttachmentScope\b/u)
  assert.match(client, /export function matchesCodevalancheAcceptedAttachmentReceipt\b/u)
  assert.equal(/export async function captureCodevalancheAuthorizedAttachmentSnapshot\b/u.test(client), false, "the retired Node capture must stay archived")
})
