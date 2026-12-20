/**
 * The composer's statement about a message typed while a run is going.
 *
 * The capability behind it was already resolved per-harness and per-preference
 * and then rendered nowhere: the composer silently steered or silently queued,
 * and `unsupportedReason` — copy written so a user would never be degraded to
 * the queue in silence — had no reader at all. These tests hold the notice to
 * saying only what the resolver actually decided.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheStudioComposerFollowUpNotice,
  describeCodevalancheStudioComposerSteerStatus,
  resolveCodevalancheStudioComposerSteerReceiptsForTranscriptTurn,
} from "../../app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel.ts"
import {
  readAgentChatComposerSteerReceiptsForConversation,
} from "../../app/studio/_components/containers/agentChatComposerSteerReceiptState.ts"
import { applyAgentChatHarnessTelemetryEvent, createAgentChatHarnessTelemetry } from "../../lib/agent/codevalancheChatLiveState.ts"
import { buildCodevalancheHarnessSteerDeliveredEnvelope, buildCodevalancheHarnessSteerPickedUpEnvelope } from "../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { resolveCodevalancheComposerFollowUpCapabilityForHarness } from "../../lib/ai/codevalancheHarnessRegistry.ts"
import { CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR } from "../../lib/ai/codevalancheComposerFollowUpContract.ts"
import { readFileSync } from "node:fs"
import path from "node:path"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"

const STEER_CAPABILITY = {
  steerSupported: true,
  effectiveBehavior: "steer",
  unsupportedReason: null,
} as const

test("an idle composer says nothing about steering", () => {
  assert.equal(
    buildCodevalancheStudioComposerFollowUpNotice({
      isRunningAgent: false,
      capability: STEER_CAPABILITY,
    }),
    null,
    "the empty state is the one users see most; it must not advertise an unused capability",
  )
})

test("a run with no resolved capability says nothing rather than guessing", () => {
  assert.equal(
    buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: true, capability: null }),
    null,
  )
})

// THE OWNER'S RULE (2026-09-04): nothing stands over the composer while a run
// behaves exactly as the setting says it will. A sentence appears only for the
// case the user cannot infer — a steer preference the harness cannot honour.
test("a steering run with nothing in flight says nothing at all", () => {
  assert.equal(
    buildCodevalancheStudioComposerFollowUpNotice({
      isRunningAgent: true,
      capability: STEER_CAPABILITY,
      harnessLabel: "Claude Code",
    }),
    null,
  )
})

test("a queued run says why the steer was refused, in the reader's words, never the resolver's English", () => {
  const capability = {
    steerSupported: false,
    effectiveBehavior: "queue",
    unsupportedReason: "Grok does not expose a native steering operation, so this message will be queued.",
  } as const
  const notice = buildCodevalancheStudioComposerFollowUpNotice({
    isRunningAgent: true,
    capability,
    harnessLabel: "Grok",
  })
  assert.ok(notice)
  assert.equal(notice.tone, "queue")
  assert.equal(notice.text, "Grok can't take messages while it's working, so your message will be queued.")
})

test("queue chosen deliberately says nothing: the queued messages speak for themselves", () => {
  assert.equal(
    buildCodevalancheStudioComposerFollowUpNotice({
      isRunningAgent: true,
      capability: { steerSupported: true, effectiveBehavior: "queue", unsupportedReason: null },
    }),
    null,
  )
})

test("already-sent messages: read says so; a message on its way says nothing (owner, 3 Nov 2026: once sent it is sent)", () => {
  const notice = buildCodevalancheStudioComposerFollowUpNotice({
    isRunningAgent: true,
    capability: STEER_CAPABILITY,
    harnessLabel: "Codex",
    steers: [
      { conversationKey: "workspace-1:conversation-1", runId: "run-1", messageId: "m-1", state: "picked_up", sameTurn: true },
      { conversationKey: "workspace-1:conversation-1", runId: "run-1", messageId: "m-2", state: "picked_up", sameTurn: false },
      { conversationKey: "workspace-1:conversation-1", runId: "run-1", messageId: "m-3", state: "steering", sameTurn: null },
    ],
  })
  assert.ok(notice)
  assert.equal(notice.text, null, "a steering run explains itself per message, not in a banner")
  // RETIRED HERE: a same-turn pickup said nothing, a later one said "Picked up
  // in the next turn", a delivered one "Steering -- ...". Read is read.
  assert.deepEqual(notice.sent.map((entry) => entry.messageId), ["m-1", "m-2", "m-3"])
  assert.equal(notice.sent[0].conversationKey, "workspace-1:conversation-1")
  assert.equal(notice.sent[0].runId, "run-1")
  assert.deepEqual(notice.sent.map((entry) => entry.text), ["Read by the agent", "Read by the agent", ""])
})

test("the mid-run lines are translated in every locale and come from the Studio bundles", () => {
  const base = { conversationKey: "workspace-1:conversation-1", runId: "run-1", messageId: "m-1" } as const
  const cases = [
    [{ ...base, state: "picked_up", sameTurn: true }, "studio.midRun.readByAgent"],
    [{ ...base, state: "picked_up", sameTurn: false }, "studio.midRun.readByAgent"],
    [{ ...base, state: "unconfirmed", sameTurn: null }, "studio.midRun.checking"],
    [{ ...base, state: "unconfirmed", sameTurn: null, retry: () => {} }, "studio.midRun.notConfirmed"],
  ] as const
  for (const [status, key] of cases) {
    const english = CODEVALANCHE_STUDIO_MESSAGES_EN[key]
    assert.equal(describeCodevalancheStudioComposerSteerStatus(status), english, key)
    for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
      const translated = createCodevalancheTranslator(locale).t(key)
      assert.ok(translated && translated !== key, `${locale} has ${key}`)
      if (locale !== "en") assert.notEqual(translated, english, `${locale} must not fall back to English for ${key}`)
    }
  }
  const model = readFileSync(
    path.join(import.meta.dirname, "../..", "app", "studio", "_components", "codevalancheStudioMidRunMessageModel.ts"),
    "utf8",
  )
  assert.doesNotMatch(model, /line: "/, "the line words come from the Studio bundles, not English literals")
})

test("B02: receipt state survives A to B to A, with a late run update scoped to its own identity", () => {
  const conversationA = "workspace-1:conversation-a"
  const conversationB = "workspace-1:conversation-b"
  const runA = "run-a"
  const runB = "run-b"
  const sharedClientId = "client-message-1"
  const native = new Map([
    [conversationA, createAgentChatHarnessTelemetry()], [conversationB, createAgentChatHarnessTelemetry()],
  ])
  const attempts = new Map()
  const accept = (key: string, runId: string, chunk: string) => applyAgentChatHarnessTelemetryEvent(
    native.get(key)!, {
      v: 1, runId, seq: 1, ts: "2026-10-15T00:00:00.000Z", kind: "tool.stdout", payloadV: 1,
      payload: { capabilityId: "external_agent.run", providerId: "external-agent", toolCallId: "test-tool", chunk },
    },
  )
  const delivered = (runId: string) => buildCodevalancheHarnessSteerDeliveredEnvelope({
    source: "codex_cli", runId, messageId: sharedClientId, turnId: "turn-1",
  })
  const read = (key: string) => readAgentChatComposerSteerReceiptsForConversation(attempts, key, native.get(key)!.steers)
  accept(conversationA, runA, delivered(runA))
  accept(conversationB, runB, delivered(runB))
  const receiptB = read(conversationB)
  assert.deepEqual(receiptB, [{ conversationKey: conversationB, runId: runB, messageId: sharedClientId, state: "steering", sameTurn: null }])

  accept(conversationA, runA, buildCodevalancheHarnessSteerPickedUpEnvelope({
    source: "codex_cli", runId: runA, messageId: sharedClientId, deliveredTurnId: "turn-1", turnId: "turn-2",
    sameTurn: false, evidence: { kind: "model_output_after_delivery", outputsAfterDelivery: 1 },
  }))
  assert.deepEqual(read(conversationA), [{ conversationKey: conversationA, runId: runA, messageId: sharedClientId, state: "picked_up", sameTurn: false }])
  assert.deepEqual(read(conversationB), receiptB, "a late acknowledgement for conversation A leaves conversation B's receipt intact")

  accept(conversationA, "run-a-next", delivered("run-a-next"))
  assert.deepEqual(
    read(conversationA).map((receipt) => [receipt.runId, receipt.state]),
    [[runA, "picked_up"], ["run-a-next", "steering"]],
    "returning to A preserves its history and the same client id in the next run is a separate receipt",
  )
})

test("B02: only the exact conversation/run/message user turn owns its pickup text", () => {
  const receipt = {
    conversationKey: "workspace-1:conversation-a",
    runId: "run-a",
    messageId: "client-message-1",
    state: "picked_up" as const,
    sameTurn: false,
    text: "Picked up in the next turn",
  }
  const resolve = (input: Partial<Parameters<typeof resolveCodevalancheStudioComposerSteerReceiptsForTranscriptTurn>[0]>) =>
    resolveCodevalancheStudioComposerSteerReceiptsForTranscriptTurn({
      conversationKey: receipt.conversationKey,
      role: "user",
      transcriptMessageIds: [],
      receipts: [receipt],
      ...input,
    })

  assert.deepEqual(resolve({
    transcriptMessageIds: ["message:desktop-run-steer:run-a:client-message-1"],
  }), [receipt], "the persisted server id and optimistic local id resolve to the same canonical steer")
  assert.deepEqual(resolve({ transcriptMessageIds: ["desktop-run-user:run-b"] }), [],
    "an ordinary current prompt receives no earlier run's pickup")
  assert.deepEqual(resolve({ transcriptMessageIds: ["desktop-run-steer:run-a-next:client-message-1"] }), [],
    "a reused client id in another run is distinct")
  assert.deepEqual(resolve({ conversationKey: "workspace-1:conversation-b", transcriptMessageIds: ["desktop-run-steer:run-a:client-message-1"] }), [],
    "a conversation switch cannot attach the receipt to a different chat")
  assert.deepEqual(resolve({ role: "assistant", transcriptMessageIds: ["desktop-run-steer:run-a:client-message-1"] }), [],
    "receipts belong only to the user message that was steered")
})

test("a delivered message is never described as read", () => {
  const delivered = describeCodevalancheStudioComposerSteerStatus({
    conversationKey: "workspace-1:conversation-1",
    runId: "run-1",
    messageId: "m-1",
    state: "steering",
    sameTurn: null,
  })
  assert.equal(delivered, "", "on its way: no line under the bubble (owner, 3 Nov 2026)")
})

// ------------------------------------------ against the REAL harness registry

test("Claude Code and Codex both resolve to a steering notice", () => {
  for (const harnessId of ["claude-code", "codex"]) {
    const capability = resolveCodevalancheComposerFollowUpCapabilityForHarness(harnessId, "steer")
    const notice = buildCodevalancheStudioComposerFollowUpNotice({
      isRunningAgent: true,
      capability,
      harnessLabel: harnessId,
    })
    assert.equal(capability.effectiveBehavior, "steer", `${harnessId} declares a native safe input and must steer`)
    assert.equal(notice, null, `${harnessId} steers, so nothing stands over the composer`)
  }
})

test("a harness with no native input resolves to the queue notice and explains itself", () => {
  const capability = resolveCodevalancheComposerFollowUpCapabilityForHarness("grok", "steer")
  const notice = buildCodevalancheStudioComposerFollowUpNotice({
    isRunningAgent: true,
    capability,
    harnessLabel: "Grok",
  })
  assert.ok(notice)
  assert.equal(notice.tone, "queue")
  assert.match(notice.text, /can't take messages while it's working/)
})

// -------------------------------------------------- worker5, 20260903 (queued
// notice on a local Claude run, "Run failed 0s" reproduction)

test("REGRESSION worker5: a fresh composer must not show 'Queued' on claude-code before settings load", () => {
  // `useCodevalancheComposerFollowUpBehavior` seeds its `preference` state
  // before the async `fetchCodevalancheDesktopSettings()` resolves. Seeding
  // it with "queue" (the old default) made
  // `resolveCodevalancheComposerFollowUpCapabilityForHarness` force
  // `effectiveBehavior: "queue"` for the ENTIRE window before that fetch
  // settled — `resolveCodevalancheComposerFollowUpCapability` treats any
  // preference other than "steer" as queue, unconditionally. On a fast local
  // run (qwen3.8:27b via Claude Code, observed failing in ~7s) that window
  // could outlast the whole run, so the composer showed "Queued — your next
  // message is held..." on a harness that steers by declaration. The fix
  // seeds the SAME constant this test pins, so the very first render already
  // resolves to steer.
  assert.equal(
    CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR,
    "steer",
    "the owner decision (2026-09-02): a message typed while the agent works reaches it the way it does in the CLI",
  )
  const capability = resolveCodevalancheComposerFollowUpCapabilityForHarness(
    "claude-code",
    CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR,
  )
  assert.equal(capability.effectiveBehavior, "steer")
  const notice = buildCodevalancheStudioComposerFollowUpNotice({
    isRunningAgent: true,
    capability,
    harnessLabel: "Claude Code",
  })
  // A steering run says nothing at all now, which is the strongest form of
  // "never shows Queued": there is no banner to be wrong.
  assert.equal(notice, null)
})

test("REGRESSION worker5: the hook seeds its initial preference from the product default, not a hardcoded queue", () => {
  // A source-text pin, not a render: `useCodevalancheComposerFollowUpBehavior`
  // is a React hook and this suite runs under plain node --test with no DOM.
  // What matters is provable without one — the initial `useState` argument is
  // the imported default constant, not a string literal that can silently
  // drift out of sync with it.
  const hookSource = readFileSync(
    path.join(import.meta.dirname, "../..", "app", "studio", "_components", "useCodevalancheComposerFollowUpBehavior.ts"),
    "utf8",
  )
  assert.match(
    hookSource,
    /useState<CodevalancheComposerFollowUpBehavior>\(CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR\)/,
    "the initial preference must be the product default constant, not a hardcoded fallback",
  )
  assert.doesNotMatch(
    hookSource,
    /useState<CodevalancheComposerFollowUpBehavior>\(\s*"queue"\s*\)/,
    "seeding \"queue\" reintroduces the false 'Queued' notice on a fast run before settings load resolves",
  )
})
