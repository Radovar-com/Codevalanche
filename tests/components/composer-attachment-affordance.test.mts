/**
 * The composer must not offer an attachment the selected model cannot read.
 *
 * Before 2026-08-06 the attach affordance
 * (`CodevalancheStudioChatPanel.tsx`, the add-menu binding) consulted only
 * `selectedWorkspace` and `isRunningAgent`. "Add photos & files" was offered on
 * every model; the refusal arrived later, at
 * `agentChatSubmitDraftPlan.ts` or at the `workspaceAgentLoop.ts` server gate.
 * Both fail closed — nothing unsafe shipped — but the user was invited to do
 * something Codevalanche had already decided to refuse
 * (docs/VISION-IMAGE-INPUT-DECISION-2026-08-05.md §1.D, §4 item 7).
 *
 * The model answer is taken from `supportsStudioChatAttachmentsModel`, the same
 * helper the submit gate calls, so the offer and the refusal cannot disagree.
 * The equivalence test below is the part that matters: it is driven by real
 * model ids and asserts the two surfaces agree for each of them.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { resolveCodevalancheStudioComposerAttachmentAffordance } from "../../app/studio/_components/codevalancheStudioChatPanelModel.ts"
import { supportsStudioChatAttachmentsModel } from "../../app/studio/_components/containers/studioChatModelRouting.ts"

function affordance(overrides: {
  hasSelectedWorkspace?: boolean
  modelSupportsAttachments?: boolean
} = {}) {
  return resolveCodevalancheStudioComposerAttachmentAffordance({
    hasSelectedWorkspace: overrides.hasSelectedWorkspace ?? true,
    modelSupportsAttachments: overrides.modelSupportsAttachments ?? true,
  })
}

test("a ready workspace with an attachment-capable model offers the attach control", () => {
  assert.deepEqual(affordance(), { enabled: true, disabledReason: null })
})

test("a model that cannot read attachments closes the affordance and says why", () => {
  const result = affordance({ modelSupportsAttachments: false })
  assert.equal(result.enabled, false)
  assert.equal(result.disabledReason, "This model can't read attachments")
})

test("the older blockers still win, and each names itself", () => {
  assert.deepEqual(
    affordance({ hasSelectedWorkspace: false }),
    { enabled: false, disabledReason: "Select a project first" },
  )
  // UPDATED 7 Oct 2026 (owner): a running agent is NO LONGER a blocker. The
  // former "Wait for the current run to finish" left a pasted screenshot
  // nowhere; a file added during a run now joins the message sent next and
  // travels with it through the queue
  // (tests/chat/codevalanche-composer-follow-up-attachments.test.mts). The resolver
  // no longer takes the run state at all.
  assert.deepEqual(
    resolveCodevalancheStudioComposerAttachmentAffordance({ hasSelectedWorkspace: true, isRunningAgent: true, modelSupportsAttachments: true } as never),
    { enabled: true, disabledReason: null },
  )
  // Workspace first: it is the blocker the user must clear before the others
  // can even be evaluated.
  assert.equal(
    affordance({ hasSelectedWorkspace: false, modelSupportsAttachments: false })
      .disabledReason,
    "Select a project first",
  )
})

test("the affordance agrees with the submit gate for every model it is asked about", () => {
  // The defect class this closes is disagreement between the two surfaces: an
  // offer the submit gate then refuses. Both read
  // supportsStudioChatAttachmentsModel, so the pin is that the affordance never
  // opens where the gate would close.
  const route = { desktopModeEnabled: false, permissionMode: "edit" as const }
  const fullDesktopRoute = { desktopModeEnabled: true, permissionMode: "full" as const }
  const cases: ReadonlyArray<{ modelId: string; route: typeof route | typeof fullDesktopRoute }> = [
    { modelId: "auto", route },
    { modelId: "openai:gpt-5.5", route },
    { modelId: "gemini:gemini-3.1-pro", route },
    { modelId: "anthropic:claude-3-5-haiku-latest", route },
    { modelId: "claude:claude-sonnet-5", route },
    { modelId: "claude:claude-sonnet-5", route: fullDesktopRoute },
    { modelId: "codex:gpt-5.5", route: fullDesktopRoute },
    { modelId: "creator-local:gemma4:12b", route },
    { modelId: "zai:glm-5.2", route },
    { modelId: "vendor:unregistered", route },
  ]

  let offered = 0
  let refused = 0
  for (const testCase of cases) {
    const gateAllows = supportsStudioChatAttachmentsModel(testCase.modelId, testCase.route)
    const result = affordance({ modelSupportsAttachments: gateAllows })
    assert.equal(
      result.enabled,
      gateAllows,
      `${testCase.modelId} (desktop=${testCase.route.desktopModeEnabled}, mode=${testCase.route.permissionMode}): `
        + `the composer ${result.enabled ? "offers" : "refuses"} an attachment while the submit gate `
        + `${gateAllows ? "allows" : "refuses"} it`,
    )
    if (gateAllows) offered += 1
    else refused += 1
  }
  assert.ok(offered > 0 && refused > 0, `the corpus must discriminate: offered=${offered} refused=${refused}`)
})

test("LM-F: a local model may be handed attachments, and the two surfaces still agree", () => {
  // Previously the composer refused attachments for local models outright.
  // Owner decision (WO §LM-F): local models get the freedom cloud models get —
  // Codevalanche delivers what it can (documents inlined, images named with the
  // honest reason they were not readable) instead of refusing the user's file.
  // The invariant this file exists for is unchanged: offer and submit gate
  // must give the SAME answer.
  const gateAllows = supportsStudioChatAttachmentsModel("creator-local:gemma4:12b")
  assert.equal(gateAllows, true)
  assert.equal(affordance({ modelSupportsAttachments: gateAllows }).enabled, true)
})
