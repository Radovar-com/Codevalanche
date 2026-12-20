import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveWebRemoteRunBinding } from '../desktop/bridge/webRemoteRunBinding.mjs'
import { buildCompanionExternalAgentInputBody, buildCompanionProtocolRunStartBody, isUpstreamRequestAllowed } from '../desktop/bridge/policy.mjs'

const paths = ['/api/codevalanche-desktop/agent/companion', '/api/codevalanche-desktop/models']
function fixture(harnessId = 'codex', permissionMode = ':read-only') {
  const driverId = { codex: 'codex', 'claude-code': 'anthropic-cli', 'gemini-cli': 'gemini' }[harnessId] ?? 'codex'
  const model = { codex: 'gpt-6.1', 'claude-code': 'claude-sonnet-5', 'gemini-cli': 'gemini-3-pro' }[harnessId] ?? 'gpt-6.1'
  const modelChoice = { connectionId: `${driverId}:fixture`, driverId, modelId: model, harnessId }
  const body = { workspaceRoot: 'C:/registered', conversationId: 'conversation_a', modelId: `${driverId}:${model}`, prompt: 'Continue the saved task.' }
  const catalog = { ok: true, workspaces: [{ id: 'workspace_a', rootDir: body.workspaceRoot }],
    conversations: [{ id: body.conversationId, workspaceId: 'workspace_a', modelId: body.modelId, reasoningEffort: 'medium', permissionMode }] }
  const models = { models: [{ id: body.modelId, source: 'live-discovery', isStaticPlaceholder: false, modelChoice,
    harnessAvailability: [{ harnessId, executable: true }] }], providerCatalogs: [{ providerId: driverId, state: 'fresh' }],
    connections: [{ connectionId: modelChoice.connectionId, driverId, status: { kind: 'runnable', capabilities: { externalAgent: true } } }] }
  const reads = [], writes = []
  const callUpstream = async path => {
    if (!paths.includes(path)) { writes.push(path); throw Error('unexpected_write') }
    reads.push(path)
    return { status: 200, text: JSON.stringify(path === paths[0] ? catalog : models) }
  }
  return { body, catalog, models, modelChoice, reads, writes, callUpstream }
}
async function refused(f, body = f.body) {
  await assert.rejects(resolveWebRemoteRunBinding(body, f.callUpstream), error => error.message === 'web_remote_route_refused')
  assert.deepEqual(f.writes, [])
  assert.ok(f.reads.every(path => paths.includes(path)))
}

for (const [harnessId, mode] of [['codex', ':read-only'], ['claude-code', 'default'], ['gemini-cli', 'default']]) test(`PC-saved ${harnessId}/${mode} produces an exact envelope admitted by native execution authority`, async () => {
  const f = fixture(harnessId, mode), result = await resolveWebRemoteRunBinding(f.body, f.callUpstream)
  assert.deepEqual(result, { ...f.body, reasoningEffort: 'medium', modelChoice: f.modelChoice, nativePermission: { contractId: harnessId, value: mode } })
  assert.deepEqual(f.reads, paths); assert.deepEqual(f.writes, [])
  assert.ok(f.reads.every(path => isUpstreamRequestAllowed('GET', path)))
  const runStart = buildCompanionProtocolRunStartBody(result)
  assert.deepEqual(runStart.engine.modelChoice, f.modelChoice)
  const requestInput = buildCompanionExternalAgentInputBody(result, 'run_fixture').toolInput
  const { resolveCodevalancheDesktopExternalAgentExecutionAuthority } = await import('./_helpers/codevalancheDesktopExternalAgentExecutionAuthority.ts')
  assert.deepEqual(await resolveCodevalancheDesktopExternalAgentExecutionAuthority({ requestInput }), { allowed: true, providerId: f.modelChoice.driverId })
})

test('browser-provided model/account, reasoning or native permission cannot change PC selections', async () => {
  for (const patch of [{ nativePermission: null }, { nativePermission: { contractId: 'codex', value: ':read-only' } }, { reasoningEffort: 'high' },
    { reasoningEffort: null }, { modelChoice: { ...fixture().modelChoice, connectionId: 'codex:forged' } }, { modelChoice: null }]) {
    const f = fixture(); await refused(f, { ...f.body, ...patch })
  }
  const f = fixture()
  const result = await resolveWebRemoteRunBinding({ ...f.body, modelChoice: { ...f.modelChoice }, reasoningEffort: 'medium', arbitrary: 'ignored' }, f.callUpstream)
  assert.equal(result.arbitrary, undefined)
  assert.deepEqual(result.modelChoice, f.modelChoice)
  assert.notEqual(result.modelChoice, f.modelChoice)
})

test('unsafe, custom, inherited and unproven saved profiles always refuse before writes', async () => {
  for (const harness of ['codex', 'claude-code', 'gemini-cli']) for (const mode of [null, '', ':workspace', ':danger-full-access', 'codevalanche:harness-default', 'plan', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto', 'auto_review', 'yolo', 'custom-profile']) {
    await refused(fixture(harness, mode))
  }
  for (const harness of ['zcode', 'deepseek-harness', 'unknown']) await refused(fixture(harness))
})

test('no conversation, duplicate conversation, missing workspace and cross-workspace roots refuse', async () => {
  for (const change of [f => { delete f.body.conversationId }, f => { f.catalog.conversations = [] },
    f => f.catalog.conversations.push({ ...f.catalog.conversations[0] }), f => { f.catalog.workspaces = [] },
    f => { f.catalog.workspaces[0].rootDir = 'C:/different' }, f => { f.catalog.conversations[0].workspaceId = 'workspace_b' },
    f => f.catalog.workspaces.push({ id: 'workspace_b', rootDir: f.body.workspaceRoot }), f => { f.catalog.conversations[0].modelId = 'codex:another' }]) {
    const f = fixture(); change(f); await refused(f)
  }
})

test('a registered workspace identity cannot be omitted or fabricated in catalog metadata', async () => {
  for (const workspaceId of [undefined, null, '', '../workspace']) {
    const f = fixture()
    f.catalog.workspaces[0].id = workspaceId
    f.catalog.conversations[0].workspaceId = workspaceId
    await refused(f)
  }
})

test('ambiguous, stale, non-executable or incomplete model/account catalogs refuse', async () => {
  for (const change of [f => { f.models.models = [] }, f => f.models.models.push({ ...f.models.models[0] }),
    f => { delete f.models.models[0].modelChoice.harnessId }, f => { f.models.models[0].modelChoice.modelId = 'wrong' },
    f => { f.models.models[0].modelChoice.options = {} }, f => { f.models.models[0].isStaticPlaceholder = true },
    f => { f.models.models[0].providerStatus = 'disabled' },
    f => { f.models.providerCatalogs[0].state = 'stale' }, f => { f.models.connections[0].status.kind = 'stale' },
    f => { f.models.connections[0].status.capabilities.externalAgent = false }, f => { f.models.connections[0].connectionId = 'codex:another' },
    f => f.models.connections.push({ ...f.models.connections[0], connectionId: 'codex:other-account' }),
    f => f.models.models[0].harnessAvailability.push({ harnessId: 'claude-code', executable: true }),
    f => { f.models.models[0].harnessAvailability[0].executable = false }]) {
    const f = fixture(); change(f); await refused(f)
  }
})

test('absent saved reasoning is omitted and malformed saved reasoning never becomes a default', async () => {
  const f = fixture(); f.catalog.conversations[0].reasoningEffort = null
  assert.equal(Object.hasOwn(await resolveWebRemoteRunBinding(f.body, f.callUpstream), 'reasoningEffort'), false)
  for (const reasoning of [3, {}, ' medium ', 'x'.repeat(300)]) {
    const f = fixture(); f.catalog.conversations[0].reasoningEffort = reasoning; await refused(f)
  }
})

test('malformed upstream responses are typed refusals and parent cancellation is preserved', async () => {
  for (const response of [{ status: 403, text: '{}' }, { status: 200, text: 'not json' }, { status: 200, text: '[]' }, { status: 200, text: '{"ok":false}' }]) {
    await assert.rejects(resolveWebRemoteRunBinding(fixture().body, async () => response), /web_remote_route_refused/)
  }
  const abort = new Error('cancelled'); abort.name = 'AbortError'
  await assert.rejects(resolveWebRemoteRunBinding(fixture().body, async () => { throw abort }), error => error === abort)
})
