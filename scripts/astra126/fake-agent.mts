import { deriveCodevalancheProviderInstance } from '../../lib/ai/codevalancheProviderConnectionDerivation.ts'
import { createCodevalancheAgentRunOwner, createInMemoryCodevalancheAgentEventStore } from '../../lib/agent/codevalancheAgentRunOwner.ts'
import { buildCodevalancheAgentStudioRunHistory } from '../../lib/agent/codevalancheAgentStudioProjection.ts'

/** The fake replaces only model transport and its desktop catalog; all eleven target routes stay real. */
export async function installMeasurementModel(page: any) {
  let messages = 0, streams = 0, serial = 0
  const runs = new Map<string, ReturnType<typeof createCodevalancheAgentRunOwner>>()
  const choice = { connectionId: deriveCodevalancheProviderInstance({ driverId: 'codex', binding: { kind: 'account', accountRef: 'astra126-fixture' } }).providerInstanceId, driverId: 'codex', modelId: 'gpt-5.6-sol', harnessId: 'codex' }
  await page.route(/\/api\/codevalanche-desktop\/models(?:\?|$)/u, (route: any) => route.fulfill({ json: { source: 'live', defaultModelId: 'codex:gpt-5.6-sol', selectedModelChoice: choice, models: [{ id: 'codex:gpt-5.6-sol', label: 'Measurement model', provider: 'codex', providerStatus: 'ready', isDefault: true, modelChoice: choice, connections: [{ connectionId: choice.connectionId, profileId: 'astra126-fixture', isActive: true }] }], harnessExecutability: { packaged: false, entries: [{ harnessId: 'codex', executable: true, reason: null }] } } }))
  await page.route('**/api/codevalanche-desktop/permissions?*', (route: any) => route.fulfill({ json: { ok: true, harnessId: 'codex', providerSupported: true, profiles: [{ id: ':workspace', description: 'Workspace access', allowed: true }] } }))
  await page.route('**/api/codevalanche-desktop/agent/running*', (route: any) => route.fulfill({ json: { ok: true, runs: [], serverNowMs: Date.now() } }))
  await page.route('**/api/codevalanche-desktop/agent/runs**', async (route: any) => {
    const request = route.request(), url = new URL(request.url())
    const match = /\/agent\/runs\/([^/]+)(.*)/u.exec(url.pathname)
    if (!match) {
      if (request.method() !== 'POST') return route.fulfill({ json: { ok: true, runs: buildCodevalancheAgentStudioRunHistory([...runs.values()].flatMap(owner => owner.events()), { workspaceRoot: url.searchParams.get('workspaceRoot'), readStateAtHead: id => runs.get(id)?.replay() }) } })
      const body = request.postDataJSON(), index = ++messages, runId = `astra126_${index}`
      const text = `ASTRA126-ANSWER-${index}\n\nA deterministic review: the implementation preserves its input and returns the result.\n\n\`\`\`typescript\nconst result = ${index}\n\`\`\`\n\nThe next step is to verify the result with the existing contract.`
      const provider = { id: 'external-agent', transport: 'in_process' as const,
        async execute() { return { ok: true, output: { assistantMessage: text } } },
        async executeStreaming(_input: unknown, emit: any) {
          emit.started()
          for (let offset = 0; offset < text.length; offset += 32) emit.stdout(`${JSON.stringify({ format: 'codevalanche.assistant_delta.v1', text: text.slice(offset, offset + 32), done: false })}\n`)
          return { ok: true, output: { assistantMessage: text, summary: `ASTRA126-ANSWER-${index}` } }
        } }
      const owner = createCodevalancheAgentRunOwner({ store: createInMemoryCodevalancheAgentEventStore(), providers: { 'external-agent': provider }, now: () => new Date().toISOString(), newId: prefix => `${prefix}_astra126_${++serial}` })
      owner.startRun({ runId, actor: { id: 'local-user', kind: 'local_user' }, workspace: body.workspace, goal: body.goal, engine: body.engine, permissionMode: 'full', permissionSnapshot: [] })
      runs.set(runId, owner)
      while (runs.size > 8) runs.delete(runs.keys().next().value!)
      return route.fulfill({ json: { ok: true, requestId: 'astra126', runId, state: owner.replay() } })
    }
    const [, runId, suffix] = match, owner = runs.get(runId!)
    if (!owner) return route.fulfill({ status: 404, json: { ok: false, error: 'fixture_run_evicted' } })
    const response = () => ({ ok: true, requestId: 'astra126', runId, state: owner.replay(), events: owner.events() })
    if (suffix === '/input') owner.requestTool({ capabilityId: 'external_agent.run', providerId: 'external-agent', toolInput: request.postDataJSON().toolInput, cancelPolicy: 'boundary_only' })
    if (suffix === '/run/stream' || suffix === '/run') {
      await owner.runNextActions()
      if (owner.replay().status === 'running') owner.finishRun()
      if (suffix === '/run/stream') { streams++; return route.fulfill({ contentType: 'text/event-stream', body: owner.events().map(event => `event: agent_event\ndata: ${JSON.stringify(event)}\n\n`).join('') + `event: final_response\ndata: ${JSON.stringify(response())}\n\n` }) }
    }
    return route.fulfill({ json: response() })
  })
  return { stats: () => ({ messages, streams, retainedRuns: runs.size }), simulatedPaths: ['/api/codevalanche-desktop/models', '/api/codevalanche-desktop/permissions', '/api/codevalanche-desktop/agent/running', '/api/codevalanche-desktop/agent/runs/**'] }
}
