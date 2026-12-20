/**
 * A CONNECTED CREDENTIAL IS USABLE, AND AN UNUSABLE ROW SAYS WHY.
 *
 * Audit 2026-09-11 measured the two halves of this on the reference system:
 *
 *  - §2.6 / #2: four of twenty-one served rows had `modelChoice: null` under a
 *    connection reading "API credential is loaded in the current Codevalanche
 *    runtime". The composer's readiness test was `Boolean(selectedChatModel)`,
 *    so they were selectable and Send answered "Select an exact account, native
 *    harness, and model" — about the model that had just been selected.
 *  - #13 / #16: the two helpers that can name the cause had no reader.
 *    `buildCodevalancheDesktopSelectedModelUnavailableMessage` had NO call site
 *    in the product; `describeCodevalancheProviderConnectionStatus` had one, in
 *    a zai-plan branch of the runtime status projection.
 *  - §5.2 point 4: with `lastModelPreference: null` the precedence chain ended
 *    in nothing, so a connected machine opened on "Select model".
 *
 * The rule pinned here is provider-agnostic on purpose: it is about an exact
 * binding this machine can execute, never about which vendor is unbound today.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  resolveCodevalancheStudioComposerModelReadiness,
  resolveCodevalancheStudioDefaultRunnableModelId,
} from "../../app/studio/_components/codevalancheStudioComposerModelReadiness.ts"
import { buildCodevalancheHarnessAvailability } from "../../lib/ai/codevalancheHarnessExecutability.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import "../helpers/codevalancheLocalizationTestBundles.mts"

const availability = (driverId: string, entries: { harnessId: string; executable: boolean; reason: string | null }[]) =>
  buildCodevalancheHarnessAvailability({ packaged: false, entries: entries as never }, driverId)

const claudeReady = availability("anthropic-cli", [{ harnessId: "claude-code", executable: true, reason: null }])

const runnableRow = {
  id: "anthropic-cli:claude-opus-5",
  label: "Claude Opus 5",
  provider: "anthropic-cli",
  providerStatus: "ready" as const,
  modelChoice: {
    connectionId: "conn-claude",
    driverId: "anthropic-cli",
    modelId: "claude-opus-5",
    harnessId: "claude-code",
  },
  harnessAvailability: claudeReady,
} as never

test("a bound row on an executable harness is runnable and says nothing", () => {
  const readiness = resolveCodevalancheStudioComposerModelReadiness({ option: runnableRow })
  assert.equal(readiness.runnable, true)
  assert.equal(readiness.reason, null)
})

test("the audited unbound row is NOT runnable and carries a reason", () => {
  // Exactly the shape the owner's models-route snapshot held for
  // deepseek:deepseek-chat — the connection is fine, there is no binding, and
  // the only harness the registry admits for it cannot run here.
  const unbound = {
    id: "deepseek:deepseek-chat",
    label: "DeepSeek Chat",
    provider: "deepseek",
    providerStatus: "degraded" as const,
    harnessAvailability: availability("deepseek", [
      { harnessId: "deepseek-harness", executable: false, reason: "not_packaged" },
    ]),
  } as never
  const readiness = resolveCodevalancheStudioComposerModelReadiness({ option: unbound })
  assert.equal(readiness.runnable, false, "a row with no exact binding must not count as a runnable selection")
  assert.notEqual(readiness.reason, null, "and it must say why, on the row")
})

test("a binding whose harness the host withdrew is refused with the harness's own name", () => {
  const withdrawn = {
    id: "creator-local:qwen3.8:27b",
    label: "Qwen3.8 27B",
    provider: "creator-local",
    modelChoice: {
      connectionId: "conn-local",
      driverId: "creator-local",
      modelId: "qwen3.8:27b",
      harnessId: "claude-code",
    },
    harnessAvailability: availability("creator-local", [
      { harnessId: "claude-code", executable: false, reason: "absent" },
    ]),
  } as never
  const readiness = resolveCodevalancheStudioComposerModelReadiness({ option: withdrawn })
  assert.equal(readiness.runnable, false)
  const english = createCodevalancheTranslator("en")
  assert.match(
    english.t(readiness.reason!.message.key, readiness.reason!.message.values),
    /Claude Code/,
    "the reason must name the harness this machine is missing",
  )
})

test("the model-unavailable sentence that had no call site reaches the reason detail (#16)", () => {
  for (const [providerStatus, fragment] of [
    ["missing_secret", "missing credentials"],
    ["not_signed_in", "not signed in"],
    ["mode_excluded", "excluded by the current AI mode"],
  ] as const) {
    const readiness = resolveCodevalancheStudioComposerModelReadiness({
      option: { ...(runnableRow as object), providerStatus } as never,
    })
    assert.equal(readiness.runnable, false, `${providerStatus} must not be runnable`)
    assert.match(readiness.reason?.detail ?? "", new RegExp(fragment))
    assert.equal(readiness.reason?.fix, "providers")
  }
})

test("a decided provider connection carries its own sentence into the reason (#13)", () => {
  const readiness = resolveCodevalancheStudioComposerModelReadiness({
    option: runnableRow,
    connections: [
      {
        connectionId: "conn-claude",
        driverId: "anthropic-cli",
        accountRef: null,
        status: {
          kind: "needs-auth",
          providerId: "anthropic-cli",
          authMode: "subscription",
          remediation: "Sign in to Claude Code with your subscription.",
        },
      },
    ] as never,
  })
  assert.equal(readiness.runnable, false)
  assert.equal(readiness.reason?.detail, "Sign in to Claude Code with your subscription.")
})

// 1.1.77.4: Codex signed in on the computer but never connected here read as ready in one list and as
// "Permissions unavailable" in the other. It is not ready; the sentence says it was found and is connected once.
test("a provider app found signed in on this computer says so, and still refuses", () => {
  const needsAuth = { kind: "needs-auth", providerId: "anthropic-cli", authMode: null, remediation: "Sign in." } as const
  const read = (status: object) => resolveCodevalancheStudioComposerModelReadiness({
    option: runnableRow,
    connections: [{ connectionId: "c", driverId: "anthropic-cli", accountRef: null, status }] as never,
  })
  const found = read({ ...needsAuth, found: "this-computer" })
  assert.equal(found.runnable, false)
  assert.equal(found.reason?.message.key, "studio.composer.modelReason.foundOnComputer")
  assert.equal(found.reason?.fix, "providers")
  assert.equal(read(needsAuth).reason?.message.key, "studio.composer.modelReason.notSignedIn")
})

test("a probe still in flight is not a refusal", () => {
  for (const status of [
    { kind: "checking", providerId: "anthropic-cli", reason: "probe-in-flight" },
    { kind: "stale", providerId: "anthropic-cli", detail: "Evidence epoch is not current." },
  ] as const) {
    const readiness = resolveCodevalancheStudioComposerModelReadiness({
      option: runnableRow,
      connections: [{ connectionId: "c", driverId: "anthropic-cli", accountRef: null, status }] as never,
    })
    assert.equal(readiness.runnable, true, `${status.kind} must not refuse the composer`)
  }
})

test("a row the host has said nothing about keeps today's behaviour", () => {
  const unanswered = { id: "auto", label: "Auto", provider: "auto" } as never
  assert.equal(resolveCodevalancheStudioComposerModelReadiness({ option: unanswered }).runnable, true)
})

test("nothing selected is not runnable and is not scolded", () => {
  const readiness = resolveCodevalancheStudioComposerModelReadiness({ option: null })
  assert.equal(readiness.runnable, false)
  assert.equal(readiness.reason, null)
})

test("the terminal default is the first row that can actually run, never `auto`", () => {
  const options = [
    { id: "auto", label: "Auto", provider: "auto" },
    {
      id: "deepseek:deepseek-chat",
      label: "DeepSeek Chat",
      provider: "deepseek",
      harnessAvailability: availability("deepseek", [
        { harnessId: "deepseek-harness", executable: false, reason: "not_packaged" },
      ]),
    },
    runnableRow,
  ] as never[]
  assert.equal(
    resolveCodevalancheStudioDefaultRunnableModelId({ options }),
    "anthropic-cli:claude-opus-5",
  )
})

test("the host's own default wins when it names a runnable row, and is skipped when it does not", () => {
  const second = {
    ...(runnableRow as object),
    id: "anthropic-cli:claude-sonnet-5",
    label: "Claude Sonnet 5",
    modelChoice: { ...(runnableRow as never as { modelChoice: object }).modelChoice, modelId: "claude-sonnet-5" },
  } as never
  const options = [runnableRow, second] as never[]
  assert.equal(
    resolveCodevalancheStudioDefaultRunnableModelId({ options, preferredModelId: "anthropic-cli:claude-sonnet-5" }),
    "anthropic-cli:claude-sonnet-5",
  )
  assert.equal(
    resolveCodevalancheStudioDefaultRunnableModelId({ options, preferredModelId: "openai:gone" }),
    "anthropic-cli:claude-opus-5",
  )
})

test("no runnable row means no default is invented", () => {
  const options = [{ id: "auto", label: "Auto", provider: "auto" }] as never[]
  assert.equal(resolveCodevalancheStudioDefaultRunnableModelId({ options }), null)
})
