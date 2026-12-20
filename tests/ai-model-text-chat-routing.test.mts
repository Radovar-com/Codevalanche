import assert from "node:assert/strict"
import { access } from "node:fs/promises"
import test from "node:test"

import {
  readAgentChatDesktopAgentWorkspaceRequiredMessage,
  agentChatDraftHasExactModelChoice,
  selectAgentChatRunRoute,
} from "../app/studio/_components/containers/agentChatRunRouteSelection.ts"

const BASE = {
  submittedPrompt: "answer exactly once",
  submittedModelId: "codex:gpt-5.6",
  attachmentCount: 0,
  selectedLocalModelIsRunnable: false,
  hasDesktopModelWorkspaceRoot: true,
  desktopModeEnabled: true,
  hasDesktopModeWorkspaceRoot: true,
} as const

test("retired text-chat and Quick Chat execution modules stay physically absent", async () => {
  for (const relativePath of [
    "../lib/ai/textChatModelRouting.ts",
    "../app/api/codevalanche-desktop/quick-chat/route.ts",
    "../app/api/codevalanche-desktop/text-chat/route.ts",
  ]) {
    await assert.rejects(access(new URL(relativePath, import.meta.url)), /ENOENT/u, relativePath)
  }
})

test("every conversation mode uses the exact selected native harness binding", () => {
  for (const mode of ["chat", "evaluate", "plan", "write"] as const) {
    assert.deepEqual(
      selectAgentChatRunRoute({ ...BASE, mode, hasExactModelChoice: true }),
      { kind: "desktop-protocol" },
      mode,
    )
  }
})

test("missing account, model, or harness evidence refuses instead of falling back", () => {
  const route = selectAgentChatRunRoute({
    ...BASE,
    mode: "chat",
    hasExactModelChoice: false,
  })
  assert.equal(route.kind, "blocked")
  assert.match(route.kind === "blocked" ? route.message : "", /an account, an AI app and a model/u)
})

test("a queued row keeps its OWN exact binding when its model has left the conversation options", () => {
  // A queued message whose model is no longer a current
  // chatModelOption resolved `submittedModel` to null, so the route derived
  // `hasExactModelChoice` from nothing and refused as "blocked" with
  // restoreDraft -- the draft was restored to the composer ~254 ms after a
  // successful claim, released, and re-claimed every lease. The row carries
  // its OWN exact account/harness/model choice and must stay runnable.
  const draftChoice = { connectionId: "sample-account", modelId: "claude-opus-5", harnessId: "claude-code" as const, driverId: "anthropic-cli" }
  assert.equal(agentChatDraftHasExactModelChoice(draftChoice), true, "a self-describing queued row is exactly bound")
  assert.equal(agentChatDraftHasExactModelChoice(null), false, "no binding at all is not exact")
  assert.equal(agentChatDraftHasExactModelChoice(undefined), false)
  // No silent fallback: a legacy choice without a harness stays unbound.
  assert.equal(agentChatDraftHasExactModelChoice({ connectionId: "sample-account", modelId: "claude-opus-5" }), false)
  // The draft is the fallback when the resolved option has no binding: this is
  // exactly `submittedModel?.modelChoice ?? draft.modelChoice` with a null option.
  const optionChoice: typeof draftChoice | undefined = undefined
  assert.equal(agentChatDraftHasExactModelChoice(optionChoice ?? draftChoice), true)
  // Routed from the draft's own binding, a queued write follow-up runs.
  const route = selectAgentChatRunRoute({
    ...BASE,
    mode: "write",
    submittedModelId: "claude:claude-opus-5",
    hasExactModelChoice: agentChatDraftHasExactModelChoice(draftChoice),
  })
  assert.deepEqual(route, { kind: "desktop-protocol" }, "the queued row auto-sends instead of bouncing to the composer")
})

test("missing workspace refuses instead of opening workspace-independent chat", () => {
  const route = selectAgentChatRunRoute({
    ...BASE,
    mode: "plan",
    hasExactModelChoice: true,
    hasDesktopModelWorkspaceRoot: false,
    hasDesktopModeWorkspaceRoot: false,
  })
  assert.deepEqual(route, {
    kind: "blocked",
    message: readAgentChatDesktopAgentWorkspaceRequiredMessage(),
    restoreDraft: true,
  })
})
