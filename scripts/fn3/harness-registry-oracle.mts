// The harness registry and provider driver tables, captured from Node's real
// modules for the native owner `codevalanche-harness-registry`:
//   - the data the crate embeds (src/registry.json);
//   - every registry function's answer over every harness, driver, dispatch,
//     CLI and model id the tables can name, plus unknown ids
//     (tests/fixtures/fn3-agent-runtime/harness-registry-node.json).
// Usage: node --experimental-strip-types scripts/fn3/harness-registry-oracle.mts
import fs from 'node:fs'
const registry = await import('../../lib/ai/codevalancheHarnessRegistry.ts')
const gateways = await import('../../lib/ai/codevalancheApiKeyHarnessGateways.ts')
const identity = await import('../../lib/ai/providerIdentity.ts')
const contracts = await import('../../lib/ai/codevalancheProviderContracts.ts')
const permission = await import('../../lib/ai/codevalancheNativePermission.ts')

// The registry data itself is written by scripts/contracts/generate-harness-registry.mts
// (the one generator); this oracle records only the functions' answers.
const { buildHarnessRegistryData, REGISTRY_JSON } = await import('../contracts/generate-harness-registry.mts')
const data = await buildHarnessRegistryData()
fs.writeFileSync(REGISTRY_JSON, JSON.stringify(data, null, 1) + '\n')

const harnessIds = [...registry.CODEVALANCHE_HARNESS_IDS, 'unknown-harness', '', 'Codex', ' codex']
const drivers = new Set<string>(['', 'unknown-driver', 'CODEX', ' codex ', 'claude', 'claude-cli', 'codevalanche-local', 'Claude-CLI'])
for (const id of identity.CODEVALANCHE_PROVIDER_DRIVER_IDS) drivers.add(id)
for (const d of registry.CODEVALANCHE_HARNESS_REGISTRY) {
  for (const id of [...d.bindings.compatibleCloudDriverIds, ...d.bindings.localDispatchDriverIds, ...d.bindings.dispatchProviderIds]) drivers.add(id)
  if (d.bindings.localDispatchProviderId) drivers.add(d.bindings.localDispatchProviderId)
}
const driverList = [...drivers].sort()
const cliIds = ['codex', 'claude', 'gemini', 'zcode', 'opencode', '', 'unknown']
const models = ['', 'auto', ' AUTO ', 'codevalanche-auto', 'plain-model', ':x', 'unknown:x', 'codex:', 'claude:opus', 'CLAUDE:opus', 'claude-cli:sonnet',
  'codevalanche-local:qwen', 'acp:agent', 'opencode:m', 'pi:m', 'muse:m', 'openai-compatible-cloud:m', ' openai:gpt-5 ', 'openai:gpt:5', 'gemini:2.5',
  'zai-plan:glm', 'deepseek:deepseek-chat', 'lmstudio:local', 'creator-local:qwen', 'Codex:gpt']
const wires = ['', ' ', 'deepseek-chat', ' deepseek-reasoner ', 'deepseek-v4-pro', 'other']
const answer = (fn: () => unknown) => { try { return { ok: fn() ?? null } } catch (error: any) { return { error: error?.code ?? String(error?.message ?? error) } } }
const executable = (allowed: readonly string[]) => (id: string) => allowed.includes(id)
const out = {
  find: Object.fromEntries(harnessIds.map(id => [id, registry.findCodevalancheHarness(id)?.id ?? null])),
  assertSelectable: Object.fromEntries(harnessIds.map(id => [id, answer(() => registry.assertCodevalancheHarnessSelectable(id).id)])),
  forCliId: Object.fromEntries(cliIds.map(id => [id, registry.resolveCodevalancheHarnessForCliId(id)?.id ?? null])),
  byDriver: Object.fromEntries(driverList.map(driver => [driver, {
    isDriverId: identity.isCodevalancheProviderDriverId(driver),
    alias: identity.resolveCodevalancheProviderDriverAlias(driver),
    persisted: identity.resolveCodevalanchePersistedProviderDriverId(driver),
    forDispatch: registry.resolveCodevalancheHarnessForDispatch(driver),
    defaultHarness: registry.resolveDefaultCodevalancheHarnessForDriver(driver),
    selectable: registry.listSelectableCodevalancheHarnessesForDriver(driver),
    selectableCodexClaudeOnly: registry.listSelectableCodevalancheHarnessesForDriver(driver, { isHarnessExecutable: executable(['codex', 'claude-code']) }),
    packagedSelectable: registry.listPackagedSelectableCodevalancheHarnessesForDriver(driver),
    blocked: registry.listBlockedCodevalancheHarnessCombinationsForDriver(driver),
    gateway: gateways.resolveCodevalancheApiKeyHarnessGateway(driver),
    cloudCompatible: Object.fromEntries(registry.CODEVALANCHE_HARNESS_IDS.map(h => [h, registry.isCodevalancheHarnessCloudDriverCompatible(h, driver)])),
  }])),
  gatewayDriversForHarness: Object.fromEntries(['claude-code', 'codex', 'gemini-cli'].map(h => [h, gateways.listCodevalancheApiKeyGatewayDriverIdsForHarness(h as any)])),
  gatewayWireModelIds: Object.fromEntries(gateways.CODEVALANCHE_API_KEY_HARNESS_GATEWAYS.map(g => [g.driverId, Object.fromEntries(wires.map(w => [w, gateways.resolveCodevalancheApiKeyGatewayWireModelId(g, w)]))])),
  models: Object.fromEntries(models.map(model => [model, {
    selection: contracts.classifyCodevalancheModelSelection(model),
    modelProviderDriverId: identity.resolveCodevalancheModelProviderDriverId(model),
    catalogHarness: Object.fromEntries(harnessIds.map(h => [h, permission.resolveCodevalancheNativePermissionCatalogHarness({ selectedModelId: model, harnessId: h })])),
  }])),
}
fs.writeFileSync('tests/fixtures/fn3-agent-runtime/harness-registry-node.json', JSON.stringify(out, null, 1) + '\n')
console.log(`harnesses ${data.harnesses.length}, drivers ${driverList.length}, models ${models.length}`)
