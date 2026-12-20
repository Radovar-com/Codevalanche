import { CODEVALANCHE_TEST_ISOLATED_ROOT } from '../_helpers/codevalancheTestSandboxIsolate.mts'
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { createJsonlCodevalancheAgentEventStore, readCodevalancheAgentDurableEventLogSnapshot } from '../../lib/agent/codevalancheAgentDurableEventLog.ts'
import { buildCodevalancheAgentApiRequest, executeCodevalancheAgentApiRequest } from '../../lib/agent/codevalancheAgentApiRuntime.ts'
import { getCodevalancheDesktopBackendLifecycleClient } from '../../lib/desktop/codevalancheDesktopBackendLifecycleClient.ts'
import { retainCodevalancheNativeRunTransport, settleCodevalancheNativeRunTransport } from '../../lib/desktop/codevalancheDesktopNativeRunTransport.ts'

function fixture() {
  const rootDir = path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, randomUUID())
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: new Date().toISOString() })
  const logId = readCodevalancheAgentDurableEventLogSnapshot(rootDir).commit!.logId
  const binding = { generation: randomUUID(), operationId: randomUUID(), journalLogId: logId, runId: 'run_stable',
    tenantId: 'tenant', userId: 'user', workspaceId: 'workspace', conversationId: 'default', origin: 'studio' as const }
  const request = buildCodevalancheAgentApiRequest({ id: 'admission', timestamp: new Date().toISOString(), payload: {
    action: 'start_run', workspace: { id: 'workspace', rootRef: 'fixture' }, actor: { id: 'user', kind: 'local_user' }, goal: 'captured goal',
  } })
  return { rootDir, store, binding, request }
}

test('concurrent native-admission replies produce one durable start and the same result', async () => {
  const f = fixture()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let entered = 0
  const deps = { store: f.store, providers: {}, now: () => new Date().toISOString(), newId: () => randomUUID(),
    reserveNativeRun: async input => {
      if (++entered === 2) release()
      await held
      return { ...f.binding, admissionRequestId: input.admissionRequestId, requestSha256: input.requestSha256 }
    },
  }
  const results = await Promise.all([executeCodevalancheAgentApiRequest(deps, f.request), executeCodevalancheAgentApiRequest(deps, f.request)])
  assert.equal(results.every(result => result.ok), true, JSON.stringify(results))
  assert.equal(results[0].runId, results[1].runId)
  const snapshot = readCodevalancheAgentDurableEventLogSnapshot(f.rootDir)
  assert.equal(snapshot.verification.verified, true)
  assert.equal(snapshot.events.filter(event => event.kind === 'run.started').length, 1)
})

test('native admission cannot change the captured body while its response is awaited', async () => {
  const f = fixture()
  const response = await executeCodevalancheAgentApiRequest({ store: f.store, providers: {}, now: () => new Date().toISOString(), newId: () => randomUUID(),
    reserveNativeRun: async input => {
      f.request.payload.goal = 'changed during admission'
      return { ...f.binding, admissionRequestId: input.admissionRequestId, requestSha256: input.requestSha256 }
    },
  }, f.request)
  assert.equal(response.ok, true)
  const snapshot = readCodevalancheAgentDurableEventLogSnapshot(f.rootDir)
  assert.equal(snapshot.events[0].payload.goal, 'captured goal')
})

test('released native transports retire their capacity before run 1025', async t => {
  const client = getCodevalancheDesktopBackendLifecycleClient()
  const capture = client.captureRequest
  client.captureRequest = message => ({ ok: true, send: async () => message.action === 'operation'
    ? { ok: true, phase: 'releasing' }
    : { ok: true, phase: 'released' } })
  t.after(() => { client.captureRequest = capture })
  let lastBinding: Parameters<typeof retainCodevalancheNativeRunTransport>[0] | undefined
  for (let index = 0; index < 1_025; index++) {
    const binding = { generation: randomUUID(), operationId: randomUUID(), journalLogId: randomUUID(), runId: `run_${index}`,
      tenantId: 'tenant', userId: 'user', workspaceId: 'workspace', conversationId: 'default', origin: 'studio' as const,
      admissionRequestId: `admission_${index}`, requestSha256: index.toString(16).padStart(64, '0') }
    const transport = retainCodevalancheNativeRunTransport(binding, randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64))
    await transport.settle({ generation: binding.generation, operationId: binding.operationId })
    lastBinding = binding
  }
  assert.ok(lastBinding)
  await settleCodevalancheNativeRunTransport(lastBinding, {
    generation: lastBinding.generation, operationId: lastBinding.operationId,
  })
})
