import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import test from "node:test"
import { buildAiConnectionModelsOptions } from "../../app/studio/settings/_components/aiConnectionModelsOptionsModel.ts"
import { applyCodevalancheStudioModelHarnessSelections, listCodevalancheStudioSelectableModels,
  type CodevalancheChatModelOption } from "../../app/studio/_components/codevalancheStudioModelPickerCatalog.ts"
import { buildCodevalancheStudioModelPickerGroups, getCodevalancheStudioModelSourceKind } from "../../app/studio/_components/codevalancheStudioModelPickerGroups.ts"
import { resolveCodevalancheStudioModelSelection } from "../../app/studio/_components/codevalancheStudioResolvedModelSelection.ts"
import { getChatModelAvailableIntelligence } from "../../app/studio/_components/codevalancheChatModelPolicy.ts"
import { buildAgentChatDesktopProtocolRunSelection } from "../../app/studio/_components/containers/agentChatDesktopProtocolRunSelection.ts"
import { agentChatModelChoiceBindsSelection } from "../../app/studio/_components/containers/agentChatRunRouteSelection.ts"
import { buildCodevalancheAgentStudioSend } from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { CodevalancheConfiguredConnectionSchema } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { CodevalancheModelChoiceSchema } from "../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import { mapCodevalancheDesktopModelsToUiOptions } from "../../lib/desktop/codevalancheDesktopModelPickerMapping.ts"

const observedAt = "2026-01-01T00:00:00.000Z"
const planConnection = createHash("sha256").update("creator-provider-connection/v1 zai-plan unnamed ").digest("hex").slice(0,32)
const dynamicId = () => "fixture-" + randomUUID().replaceAll("-", "")

// The test starts at the host response. A catalog reference is descriptive,
// whereas the chat row carries the exact binding the host selected.
function planRow(modelId: string) {
  return {
    id: "zai-plan:" + modelId, label: modelId === "fixture-next" ? "Fixture-Next (Coding Plan)" : "Plan " + modelId, provider: "zai-plan", providerStatus: "ready",
    source: "live-discovery", modelSource: { kind: "subscription", name: "Z.ai" },
    modelChoice: CodevalancheModelChoiceSchema.parse({
      driverId: "zai-plan", modelId, harnessId: "zcode", connectionId: planConnection,
    }),
    harnessAvailability: [{ harnessId: "zcode", executable: true, reason: null }],
  } as const
}

function planEntry(row: ReturnType<typeof planRow>) {
  const connectionId = "cvconn_00000000-0000-4000-8000-000000000001"
  const axis = (state: string) => ({ state, freshness: "current", reason: "owner_observation" })
  return CodevalancheConfiguredConnectionSchema.parse({
    kind: "native_account", connectionId, driverId: "zai-plan", harnessId: "zcode", label: "ZCode",
    method: "official_login", profileId: null, legacyConnectionId: planConnection, configurationRevision: null,
    modelSelection: { kind: "agent_default", availability: "unqualified", effectiveModelId: null,
      reason: "native_default_transport_unqualified" },
    stateVector: {
      connectionId, providerId: "zai-plan", configRevision: null, activationId: null, credentialRef: null,
      runtimeRevision: null, mutationState: "idle", revision: 1, observedAt, freshness: "current",
      configuration: axis("saved"), install: axis("installed"), auth: axis("unknown"), catalog: axis("discovered"),
      probe: axis("untested"), policy: axis("allowed"), role: axis("not_qualified"),
      credential: { saved: axis("unknown"), loaded: axis("unknown") },
    },
    modelReferences: [{ modelId: row.id, label: row.label, source: row.source, scope: "provider_catalog" }],
  })
}

function mapped(entry: ReturnType<typeof planEntry>, models: CodevalancheChatModelOption[]) {
  return mapCodevalancheDesktopModelsToUiOptions({
    source: "live", degraded: false, fallbackReason: null, defaultModelId: "",
    models, catalogModels: [...models], configuredConnectionInventory: {
      schemaVersion: 1, generation: "fixture", observedAt, entries: [entry],
      sources: { apiKeys: "unavailable", accounts: "current", local: "current" },
    },
  }, null)
}

test("a host-projected plan model keeps its exact identity from Settings and chat to both Send fields", () => {
  for (const modelId of ["glm-5.2", "fixture-next", dynamicId()]) {
    const row = planRow(modelId)
    const entry = planEntry(row)
    const answer = mapped(entry, [row])
    const settings = buildAiConnectionModelsOptions({ entry, models: answer.catalogModels ?? [] })
    assert.deepEqual(settings.models.map(item => [item.id, item.label, item.source, item.visible, item.choice]),
      [[row.id, row.label, "live-discovery", true, null]])
    assert.equal(settings.automaticSelected, false)
    const options = listCodevalancheStudioSelectableModels(applyCodevalancheStudioModelHarnessSelections(answer.models, {}))
    const groups = buildCodevalancheStudioModelPickerGroups([...options], row.id)
    assert.deepEqual(groups.map(group => [group.label, group.preferred.id]), [[row.label, row.id]])
    const resolved = resolveCodevalancheStudioModelSelection({ requestedModelId: row.id, options })
    assert.equal(resolved.runnable, true)
    const option = resolved.option
    assert.ok(option?.modelChoice)
    assert.equal(getCodevalancheStudioModelSourceKind(option), "subscription")
    assert.deepEqual(option.modelChoice, row.modelChoice)
    assert.equal(option.contextWindow, undefined)
    assert.equal(option.seesImages, undefined)
    if (modelId.startsWith("fixture-")) {
      assert.deepEqual(getChatModelAvailableIntelligence({ id: option.id, harnessId: option.modelChoice.harnessId,
        reasoningEfforts: option.reasoningEfforts }), [])
    }

    assert.equal(agentChatModelChoiceBindsSelection({ selectedModelId: option.id, modelChoice: option.modelChoice }), true)
    const selection = buildAgentChatDesktopProtocolRunSelection({
      modelId: option.id, modelChoice: option.modelChoice, id: "draft", createdAt: observedAt,
      attachments: [], mode: "chat", reasoningEffort: null, body: "Fixture",
    }, false)
    const input = { ...selection, workspaceRoot: "/fixture", prompt: "Fixture" }
    const body = JSON.parse(buildCodevalancheAgentStudioSend({ ...input, voiceTurn: false, incidentId: "fixture" }, input).body)
    assert.equal(body.engine.providerId, "zai-plan")
    assert.equal(body.send.capabilityId, "external_agent.run")
    for (const part of [body.engine, body.send.toolInput]) {
      assert.equal(part.selectedModelId, row.id)
      assert.deepEqual(part.modelChoice, { connectionId: planConnection, driverId: "zai-plan", harnessId: "zcode", modelId })
      assert.equal(Object.hasOwn(part, "reasoningEffort"), false)
    }
  }
})

test("a reference alone, a withdrawn harness and same-name alternatives cannot supply the plan binding", () => {
  const modelId = dynamicId()
  const plan = planRow(modelId)
  const entry = planEntry(plan)
  const peers = (["zai", "codex"] as const).map(provider => {
    const harnessId: "claude-code" | "codex" = provider === "zai" ? "claude-code" : "codex"
    return { id: provider + ":" + modelId, label: plan.label, provider, providerStatus: "ready",
      modelChoice: CodevalancheModelChoiceSchema.parse({ driverId: provider, modelId, harnessId,
        connectionId: (provider === "zai" ? "b" : "c").repeat(32) }),
      harnessAvailability: [{ harnessId, executable: true, reason: null }] } as const
  })
  const otherPlan = planRow("glm-5.2")
  assert.deepEqual(mapped(entry, [otherPlan]).models, [otherPlan])
  assert.deepEqual(mapped(entry, []).models, [])
  const peersOnly = mapped(entry, peers).models
  assert.deepEqual(peersOnly, peers)
  for (const peer of peersOnly) {
    assert.equal(agentChatModelChoiceBindsSelection({ selectedModelId: plan.id, modelChoice: peer.modelChoice }), false)
  }
  const offered = mapped(entry, [...peers, plan]).models
  const group = buildCodevalancheStudioModelPickerGroups(offered, plan.id).find(item => item.preferred.id === plan.id)
  assert.deepEqual(group?.preferred.modelChoice, plan.modelChoice)
  const withdrawn = { ...plan, harnessAvailability: [{ harnessId: "zcode", executable: false, reason: "not_executable" }] } as const
  const options = listCodevalancheStudioSelectableModels(applyCodevalancheStudioModelHarnessSelections(
    mapped(entry, [...peers, withdrawn]).models, {}))
  assert.deepEqual(options.map(row => row.id), peers.map(row => row.id))
  for (const requestedModelId of [plan.id, "zai-plan:fixture-unlisted"]) {
    const missing = resolveCodevalancheStudioModelSelection({ requestedModelId, options })
    assert.equal(missing.runnable, false)
    assert.equal(missing.option, null)
    assert.equal(missing.connectionId, null)
    assert.equal(missing.harnessId, null)
  }
})
