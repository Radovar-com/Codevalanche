import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheStudioComposerBannerStack } from "../../app/studio/_components/codevalancheStudioComposerBannerStackModel.ts"

test("composer banner stack keeps the canonical goal approval queue order", () => {
  const stack = buildCodevalancheStudioComposerBannerStack({
    hasActiveGoal: true,
    hasPendingApproval: true,
    queuedPromptCount: 2,
  })

  assert.deepEqual(stack, [
    { kind: "goal", group: "status", connectedAbove: false },
    { kind: "approval", group: "operational", connectedAbove: false },
    { kind: "queue", group: "operational", connectedAbove: true },
  ])
  assert.equal(Object.isFrozen(stack), true)
  assert.equal(stack.every((item) => Object.isFrozen(item)), true)
})

test("composer banner stack collapses missing banners without changing relative order", () => {
  assert.deepEqual(
    buildCodevalancheStudioComposerBannerStack({
      hasActiveGoal: false,
      hasPendingApproval: true,
      queuedPromptCount: 1,
    }),
    [
      { kind: "approval", group: "operational", connectedAbove: false },
      { kind: "queue", group: "operational", connectedAbove: true },
    ],
  )
  assert.deepEqual(
    buildCodevalancheStudioComposerBannerStack({
      hasActiveGoal: true,
      hasPendingApproval: false,
      queuedPromptCount: 1,
    }),
    [
      { kind: "goal", group: "status", connectedAbove: false },
      { kind: "queue", group: "operational", connectedAbove: false },
    ],
  )
  assert.deepEqual(
    buildCodevalancheStudioComposerBannerStack({
      hasActiveGoal: false,
      hasPendingApproval: false,
      queuedPromptCount: 0,
    }),
    [],
  )
})

test("queue joins only an immediately preceding approval", () => {
  const withApproval = buildCodevalancheStudioComposerBannerStack({
    hasActiveGoal: false,
    hasPendingApproval: true,
    queuedPromptCount: 1,
  })
  const withoutApproval = buildCodevalancheStudioComposerBannerStack({
    hasActiveGoal: true,
    hasPendingApproval: false,
    queuedPromptCount: 1,
  })

  assert.equal(withApproval.find((item) => item.kind === "queue")?.connectedAbove, true)
  assert.equal(withoutApproval.find((item) => item.kind === "queue")?.connectedAbove, false)
})

test("run-plan HUD leads the stack as a status banner when visible", () => {
  const stack = buildCodevalancheStudioComposerBannerStack({
    hasActiveGoal: true,
    hasPendingApproval: true,
    queuedPromptCount: 1,
    hasRunPlanHud: true,
  })

  assert.deepEqual(stack.map((item) => item.kind), ["run-hud", "goal", "approval", "queue"])
  assert.equal(stack[0].group, "status")
  // Absent flag keeps the legacy stack byte-identical.
  assert.deepEqual(
    buildCodevalancheStudioComposerBannerStack({
      hasActiveGoal: false,
      hasPendingApproval: false,
      queuedPromptCount: 0,
      hasRunPlanHud: false,
    }),
    [],
  )
})

test("usage-limit warning tops the stack as ambient status", () => {
  const stack = buildCodevalancheStudioComposerBannerStack({
    hasActiveGoal: true,
    hasPendingApproval: true,
    queuedPromptCount: 1,
    hasRunPlanHud: true,
    hasUsageLimitWarning: true,
  })

  assert.deepEqual(stack.map((item) => item.kind), ["usage-warning", "run-hud", "goal", "approval", "queue"])
  assert.deepEqual(stack[0], { kind: "usage-warning", group: "status", connectedAbove: false })
  // A status card must not fuse the first operational panel to itself.
  assert.equal(stack.find((item) => item.kind === "approval")?.connectedAbove, false)
  // Absent flag keeps the legacy stack byte-identical.
  assert.deepEqual(
    buildCodevalancheStudioComposerBannerStack({
      hasActiveGoal: true,
      hasPendingApproval: false,
      queuedPromptCount: 0,
    }),
    [{ kind: "goal", group: "status", connectedAbove: false }],
  )
})

test("invalid queue counts fail closed without fabricating queue state", () => {
  for (const queuedPromptCount of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    assert.deepEqual(
      buildCodevalancheStudioComposerBannerStack({
        hasActiveGoal: false,
        hasPendingApproval: false,
        queuedPromptCount,
      }),
      [],
    )
  }
})
