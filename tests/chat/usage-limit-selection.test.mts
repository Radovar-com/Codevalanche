import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheProviderInstanceId } from "../../lib/ai/codevalancheProviderContracts.ts"
import { buildCodevalancheStudioCarbonPickerProjection } from "../../app/studio/_components/codevalancheStudioModelPickerCarbonModel.ts"
import {
  deriveCodevalancheStudioProviderUsageLimitFlags,
  deriveCodevalancheStudioUsageLimitWarning,
} from "../../app/studio/_components/containers/codevalancheDesktopUsageLimitWarning.ts"

const nowMs = Date.parse("2026-10-10T12:00:00Z")
const main = "a".repeat(32) as CodevalancheProviderInstanceId
const peer = "b".repeat(32) as CodevalancheProviderInstanceId
const configured = "cvconn_01234567-1234-4321-8123-123456789abc"
const row = (connectionId: string | null, full: boolean) => ({
  connectionId, fiveHourStatus: full ? "rejected" : "allowed", rateLimitType: "seven_day",
  fiveHourResetsAt: nowMs / 1000 + 7200, rateLimitObservedAt: nowMs - 1000,
  rateLimitWindows: [{ windowName: "seven_day", windowMinutes: 10080, resetsAt: nowMs / 1000 + 7200,
    observedAt: nowMs - 1000, usedPercent: full ? 100 : 4 }],
})

function project(driverId: "anthropic-cli" | "codex", primaryFull: boolean, peerFull?: boolean,
  selectedConnectionId = peer, dismissedWindowKeys: string[] = []) {
  const modelId = driverId === "codex" ? "gpt-5" : "claude-sonnet-5-5"
  const selectedModelId = driverId + ":" + modelId
  const option = {
    id: selectedModelId, label: modelId, provider: driverId, providerStatus: "ready",
    modelChoice: { driverId, modelId, connectionId: selectedConnectionId,
      harnessId: driverId === "codex" ? "codex" : "claude-code" },
    connections: [
      { connectionId: main, profileId: "default", alias: "Main", isActive: true },
      { connectionId: peer, profileId: "acct_aaaaaaaa", alias: "Peer", isActive: false },
    ],
  } as const
  const input = {
    selectedConnectionId, selectedModelId, nowMs, dismissedWindowKeys,
    providers: { [driverId]: row(null, primaryFull) },
    defaultSourceBindings: { [driverId]: { configuredConnectionId: configured, legacyConnectionId: main,
      authenticationGeneration: "generation", storedUsageBound: true } },
    connections: { [driverId]: peerFull === undefined ? {} : { [peer]: row(peer, peerFull) } },
  }
  const warning = deriveCodevalancheStudioUsageLimitWarning(input)
  const providerLimitFlags = deriveCodevalancheStudioProviderUsageLimitFlags(input)
  const picker = buildCodevalancheStudioCarbonPickerProjection({
    selectedModelId, selectedModel: option, modelOptions: [option], unavailableModelRows: [],
    providerLimitFlags, canSelectRunModelChoice: true, automaticLabel: "Automatic",
  })
  const sections = picker.providerTabs.flatMap(tab => tab.sections)
  assert.equal(sections.length, 2)
  for (const section of sections) {
    assert.equal(section.rows.length, 1)
    assert.equal(section.rows[0]?.limitReached, section.limitReached)
  }
  return { warning, trigger: Boolean(providerLimitFlags[driverId]),
    marks: Object.fromEntries(sections.map(section => [section.connectionId!, section.limitReached])) }
}

for (const driver of ["anthropic-cli", "codex"] as const) {
  test(driver + " selected connection controls the warning and the matching row", () => {
    const fresh = project(driver, true, false)
    assert.equal(fresh.warning, null)
    assert.equal(fresh.trigger, false)
    assert.deepEqual(fresh.marks, { [main]: true, [peer]: false })
    const blocked = project(driver, false, true)
    assert.equal(blocked.warning?.severity, "reached")
    assert.equal(blocked.trigger, true)
    assert.deepEqual(blocked.marks, { [main]: false, [peer]: true })
    const dismissed = [blocked.warning!.windowKey]
    assert.equal(project(driver, true, true, main, dismissed).warning?.severity, "reached")
    assert.equal(project(driver, true, true, peer, dismissed).warning, null)
  })

  test(driver + " missing connection usage does not inherit the primary limit", () => {
    const absent = project(driver, true)
    assert.equal(absent.warning, null)
    assert.deepEqual(absent.marks, { [main]: true, [peer]: false })
  })
}

test("configured subscriptions need the corresponding reading and current source", () => {
  const warning = (managed: boolean, storedUsageBound: boolean, generation: string) => {
    const input = {
      nowMs, selectedModelId: "anthropic-cli:claude-sonnet-5-5", selectedConnectionId: configured, dismissedWindowKeys: [],
      providers: { "anthropic-cli": row(null, true) },
      connections: { "anthropic-cli": { [peer]: row(peer, false) } },
      defaultSourceBindings: { "anthropic-cli": { configuredConnectionId: configured, legacyConnectionId: main,
        authenticationGeneration: "current", storedUsageBound } },
      targets: [{ providerId: "anthropic-cli", key: "local", managed, legacyConnectionId: managed ? peer : main,
        configuredConnectionId: configured, authenticationGeneration: generation }] as const,
    }
    return deriveCodevalancheStudioUsageLimitWarning(input)
  }
  assert.equal(warning(false, true, "current")?.severity, "reached")
  assert.equal(warning(false, false, "current"), null)
  assert.equal(warning(false, true, "previous"), null)
  assert.equal(warning(true, true, "current"), null)
})
