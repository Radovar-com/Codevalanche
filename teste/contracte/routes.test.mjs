// Small preflight over the shipped closed route adapter. These reuse the
// start/input/approval DTO boundaries exercised by browser-core-caller-contract
// and agent-protocol-client tests; they do not run Rust or a real agent.
import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveBrowserOperation, dispatchBrowserOperation } from '../../desktop/bridge/browser/dispatch.mjs'

const root = 'C:/playlist-fixture'
const policy = { rootAllowed: value => value === root, registeredRootAllowed: value => value === root }
const start = () => ({ operationId: 'runs.start', params: {}, payload: {
  id: 'req_playlist_fixture', acceptedPrompt: 'fixture task',
  workspace: { id: 'workspace_fixture', rootRef: `local:${root}` },
  engine: { selectedModelId: 'codex:fixture' },
} })

test('pornirea reconstruiește DTO-ul închis către ruta nativă', () => {
  const result = resolveBrowserOperation(start(), policy)
  assert.equal(result.ok, true)
  assert.equal(result.method, 'POST')
  assert.equal(result.path, '/api/codevalanche-desktop/agent/runs')
  assert.deepEqual(result.body, {
    id: 'req_playlist_fixture', acceptedPrompt: 'fixture task', goal: null,
    workspace: { id: 'workspace_fixture', rootRef: 'local:C:/playlist-fixture', conversationId: null },
    engine: { selectedModelId: 'codex:fixture', source: 'manual' },
  })
})

test('mesajul agentului păstrează identitatea și textul exact', () => {
  const payload = { id: 'req_input_fixture', capabilityId: 'external_agent.run', providerId: 'external-agent',
    toolCallId: 'tool_fixture', toolInput: { prompt: '  Text de probă 🧊\r\n', workspaceRoot: root }, deadlineAt: null }
  const result = resolveBrowserOperation({ operationId: 'runs.input', params: { runId: 'run_fixture' }, payload }, policy)
  assert.equal(result.ok, true)
  assert.equal(result.path, '/api/codevalanche-desktop/agent/runs/run_fixture/input')
  assert.equal(result.method, 'POST')
  assert.deepEqual(result.body, payload)
})

test('aprobarea și refuzul păstrează grantul și motivul', () => {
  for (const grant of ['auto', 'batch', 'deny']) {
    const payload = { approvalId: 'approval_fixture', scope: 'terminal.exec', grant,
      batched: grant === 'batch', reason: grant === 'deny' ? 'decizie de probă' : '' }
    const result = resolveBrowserOperation({ operationId: 'runs.approve', params: { runId: 'run_fixture' }, payload }, policy)
    assert.equal(result.ok, true)
    assert.equal(result.path, '/api/codevalanche-desktop/agent/runs/run_fixture/approve')
    assert.equal(result.method, 'POST')
    assert.deepEqual(result.body, payload)
  }
})

test('schema refuză granturi inventate și câmpuri suplimentare', () => {
  for (const extra of [{ grant: 'invented' }, { force: true }]) {
    const result = resolveBrowserOperation({ operationId: 'runs.approve', params: { runId: 'run_fixture' },
      payload: { approvalId: 'approval_fixture', scope: 'terminal.exec', grant: 'auto', ...extra } }, policy)
    assert.equal(result.ok, false)
    assert.equal(result.status, 400)
    assert.equal(result.reason, 'browser_operation_payload_invalid')
  }
})

test('pornirea refuză alt proiect și o identitate de sesiune injectată', () => {
  const foreign = start()
  foreign.payload.workspace.rootRef = 'local:C:/another-fixture'
  assert.equal(resolveBrowserOperation(foreign, policy).reason, 'workspace_root_invalid')
  const injected = start()
  injected.payload.tenantId = 'tenant_injected'
  assert.equal(resolveBrowserOperation(injected, policy).reason, 'browser_operation_payload_invalid')
})

test('transportul refuză apelul neautorizat și păstrează refuzul nativ', async () => {
  let calls = 0
  const options = { ...policy, target: 'http://127.0.0.1:1', headers: value => value,
    fetchImpl: async () => { calls++; return Response.json({ ok: false, error: 'run_state_degraded' }, { status: 409 }) } }
  const denied = await dispatchBrowserOperation(start(), { ...options, authorized: () => false })
  assert.equal(denied.status, 401)
  assert.equal(calls, 0)
  const refused = await dispatchBrowserOperation(start(), { ...options, authorized: () => true })
  assert.equal(calls, 1)
  assert.equal(refused.status, 409)
  assert.deepEqual(JSON.parse(refused.text), { ok: false, error: 'run_state_degraded' })
})
