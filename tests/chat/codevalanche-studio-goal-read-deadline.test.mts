import assert from "node:assert/strict"
import { setImmediate as nextTurn } from "node:timers/promises"
import test from "node:test"
import { HookFixture } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const goals = await import("../../app/studio/_components/containers/agentChatGoals.ts")
const { mergeAgentChatGoalSnapshots } = await import("../../app/studio/_components/containers/agentChatGoalSnapshots.ts")
const { buildStudioChatConversationKey } = await import("../../app/studio/_components/containers/studioConversationChatState.ts")
const { isDraftWorkspaceConversationId } = await import("../../lib/codevalanche/workspace/workspaceConversationTypes.ts")
const { codevalancheRoutePath } = await import("../../lib/generated/contracts/workspace-routes/index.ts")
const { translateCodevalancheStudio: studioT } = await import("../../lib/localization/codevalancheStudioLocalization.ts")

test("an unanswered project goal read reports the localized failure and the same view can retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const workspaceId = "fixture/project ?&"
  const a = "conversation A", b = "conversation/B"
  const goalRoute = (conversationId: string) =>
    codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param/goals", workspaceId, conversationId)
  const calls: { url: string; signal?: AbortSignal | null }[] = []
  const delayedB = Promise.withResolvers<Response>()
  const answer = (conversationId: string, revision: number) => {
    const goal = {
      id: `goal-${conversationId}`, workspaceId, conversationId,
      objective: "Synthetic goal", status: "active", controlState: "running", controlRevision: revision,
      updatedAt: "2026-11-30T00:00:00Z",
    }
    return Response.json({ ok: true, goals: [goal], activeGoal: goal })
  }
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    assert.equal(init?.method ?? "GET", "GET", "refreshing goals must not issue a mutation")
    assert.equal(init?.cache, "no-store")
    const attempt = calls.length
    calls.push({ url, signal: init?.signal })
    if (attempt === 0) return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
    })
    if (attempt === 2) return delayedB.promise
    return Promise.resolve(answer(a, attempt))
  })

  const errors: unknown[] = []
  const activeConversationKeyRef = { current: "" }
  const registry = new HookFixture().load("app/studio/_components/containers/useAgentChatGoalRegistry.ts",
    ["useAgentChatGoalRegistry", "CONTROL_CONFLICTS"], {
      ...goals, mergeAgentChatGoalSnapshots, buildStudioChatConversationKey, isDraftWorkspaceConversationId, studioT,
      useNowMs: () => 0,
    })
  t.after(() => registry.unmount())
  const visit = (conversationId: string) => {
    activeConversationKeyRef.current = buildStudioChatConversationKey(workspaceId, conversationId)
    registry.render({ workspaceId, conversationId, activeConversationKeyRef, authorityIdentity: "fixture-authority",
      setError: (message: unknown) => errors.push(message) })
  }

  visit(a)
  const first = calls[0]?.signal
  assert.ok(first)
  t.mock.timers.tick(59_999)
  assert.equal(first.aborted, false)
  assert.deepEqual(errors, [])
  t.mock.timers.tick(1)
  await nextTurn()
  assert.equal(first.reason?.code, "native_request_timeout")
  assert.deepEqual(errors, [studioT("studio.goal.loadFailed")])
  assert.equal(calls.length, 1)

  await registry.tree.refreshConversationGoals({ showList: true })
  registry.render()
  assert.equal(registry.tree.activeGoal?.id, `goal-${a}`)
  assert.equal(registry.tree.goalListVisible, true)

  visit(b)
  const old = calls[2]?.signal
  assert.ok(old)
  assert.equal(old.aborted, false)
  visit(a)
  assert.equal(old.aborted, true)
  delayedB.resolve(answer(b, 99))
  await nextTurn()
  registry.render()
  assert.equal(registry.tree.activeGoal?.id, `goal-${a}`)
  assert.equal(registry.tree.activeGoal?.controlRevision, 3)
  assert.deepEqual(errors, [studioT("studio.goal.loadFailed")])
  assert.deepEqual(calls.map(call => call.url), [goalRoute(a), goalRoute(a), goalRoute(b), goalRoute(a)])
})

test("saved goals the engine cannot read are reported in the person's language, for a read and for a change", async () => {
  const fetchImpl = async () => Response.json({ ok: false, error: "goal_ledger_invalid" }, { status: 500 })
  const at = { workspaceId: "fixture", conversationId: "a", fetchImpl }
  const read = await goals.fetchAgentChatConversationGoals(at)
  const changed = await goals.postAgentChatConversationGoalAction({ ...at, action: { action: "set_goal", objective: "New" } })
  for (const answer of [read, changed]) {
    assert.equal(answer.ok, false)
    assert.equal(answer.error, studioT("studio.goal.loadFailed"))
  }
})
