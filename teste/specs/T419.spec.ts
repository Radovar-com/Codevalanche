import { test, expect } from '../fixtures/installed.ts'
import { startSimulatedMission } from '../lib/mission-journey.ts'
import { api, history, journey, readRun } from '../lib/user-journeys.ts'
import { createCodevalancheAgentProtocolRequestId } from '../../lib/agent/codevalancheAgentProtocolClient.ts'

const code = 'T419'
const workerTitle = 'QA T419 device-only worker'
const privateAnswer = 'MISSION_FIXTURE_QUESTION_ANSWERED'
const wakeHeading = 'Codevalanche: a message from the conversation'
const finishedStatus = 'finished its turn'
const ownerClock = /^(?:The owner wrote [^\n]*|You have sent [^\n]* since the owner last wrote\.)\n\n/
const deviceOnlyNotice = "The owner keeps results on this device, so its answer is not copied here; it is in the agent's conversation."

test('T419 @P2 — Trezirea nativă păstrează starea și linkul cu politica de date pe dispozitiv', async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, 'Promptul nativ de trezire conține starea și linkul fără răspunsul workerului. Jurnalul workerului păstrează răspunsul exact.', async () => {
    const { workspace, worker, route, overview } = await startSimulatedMission(app, code, workerTitle)
    const workerScope = { ...workspace, conversationId: worker.conversationId }
    const workerRuns = () => history(app, workerScope)
    const coordinatorRuns = () => history(app, workspace)
    const reportEntries = async (conversationId: string) => {
      const reportRoute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
        + '/conversations/' + encodeURIComponent(conversationId) + '/report'
      const { report } = await api(app, reportRoute)
      expect(report.workspaceId).toBe(workspace.id)
      expect(report.entriesTruncated).toBe(false)
      return report.entries as { id: string; kind: string; body: string }[]
    }

    // The existing question mode holds the only worker until the policy is confirmed.
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 30_000 }).toBe('waiting_on_you')
    const waitingRuns = await workerRuns()
    expect(waitingRuns).toHaveLength(1)
    const workerRunId = waitingRuns[0]!.runId
    const waiting = await readRun(app, workerRunId)
    const requestId = 'codex_fixture-question'
    expect(waiting.state?.status).toBe('waiting_user_input')
    expect(waiting.state?.workspace).toMatchObject({ id: workspace.id, conversationId: worker.conversationId })
    expect(waiting.state?.pendingUserQuestion).toMatchObject({ requestId, status: 'waiting' })
    const requests = waiting.events?.filter(event => event.kind === 'user_question.requested') ?? []
    expect(requests).toHaveLength(1)
    const request = requests[0]!
    expect(request.payload).toMatchObject({ requestId })

    const { state } = await api(app, route)
    const revision = state.project.dataPolicy?.revision ?? 0
    const { state: updated } = await api(app, route, 'POST', {
      action: 'data_policy', boundary: 'device_only', expectedPolicyRevision: revision,
    })
    const policy = { boundary: 'device_only', revision: revision + 1 }
    expect(updated.project.dataPolicy).toMatchObject(policy)
    expect((await api(app, route)).state.project.dataPolicy).toMatchObject(policy)

    const previousCoordinatorRuns = new Set((await coordinatorRuns()).map(row => row.runId))
    await api(app, '/api/codevalanche-desktop/agent/runs/' + encodeURIComponent(workerRunId) + '/question', 'POST', {
      id: createCodevalancheAgentProtocolRequestId('req_question'),
      requestId,
      expectedRequestEventRef: 'native-request:' + workerRunId + ':' + request.seq,
      expectedRequestRevision: request.seq,
      answers: { question_1: { selectedOptionIds: ['option_1'] } },
    })

    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 45_000 }).toBe('done_not_verified')
    const finished = await readRun(app, workerRunId)
    expect(finished.state?.status).toBe('finished')
    expect(finished.state?.workspace).toMatchObject({ id: workspace.id, conversationId: worker.conversationId })
    const workerCalls = finished.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
    expect(workerCalls.map(call => call.status)).toEqual(['resolved'])
    expect(workerCalls[0]!.output).toMatchObject({ assistantMessage: privateAnswer })
    expect((await workerRuns()).map(row => row.runId)).toEqual([workerRunId])
    const exactWorkerRows = async () => (await reportEntries(worker.conversationId))
      .filter(row => row.kind === 'agent' && row.body === privateAnswer)
    await expect.poll(async () => (await exactWorkerRows()).length, { timeout: 20_000 }).toBe(1)

    const completionWakes = async () => {
      const recent = (await coordinatorRuns()).filter(row => !previousCoordinatorRuns.has(row.runId))
      const runs = await Promise.all(recent.map(async row => ({ runId: row.runId, native: await readRun(app, row.runId) })))
      return runs.flatMap(({ runId, native }) => (native.state?.toolCalls ?? []).flatMap(call => {
        if (call.capabilityId !== 'external_agent.run') return []
        const input = call.input as { prompt?: unknown; displayPrompt?: unknown } | undefined
        // A wake opens with the owner clock line, then the app's message.
        const body = typeof input?.prompt === 'string' ? input.prompt.replace(ownerClock, '') : ''
        if (!body.startsWith(wakeHeading) || !body.includes(finishedStatus)) return []
        return [{ runId, status: native.state?.status, callStatus: call.status, prompt: input!.prompt,
          displayPrompt: input!.displayPrompt, scope: native.state?.workspace }]
      }))
    }
    await expect.poll(async () => (await completionWakes()).map(wake => wake.status),
      { timeout: 35_000, message: 'Trebuie să existe o singură trezire nativă încheiată pentru rezultatul workerului.' })
      .toEqual(['finished'])
    const wakes = await completionWakes()
    expect(wakes).toHaveLength(1)
    const wake = wakes[0]!
    expect(wake.scope).toMatchObject({ id: workspace.id, conversationId: workspace.conversationId })
    expect(wake.callStatus).toBe('resolved')
    const link = 'codevalanche://conversation/' + worker.conversationId
    expect(wake.prompt).toContain('"' + workerTitle + '" (' + link + ').')
    expect(wake.prompt).toContain(link + ') ' + finishedStatus + '.')
    expect(wake.prompt).toContain(deviceOnlyNotice)
    expect(wake.prompt).not.toContain(privateAnswer)
    expect(wake.displayPrompt).toBe(wake.prompt)

    // The local UI journal and the provider's input have different owners.
    // The CLI fixture journals the selected mode and turn ID, not the text
    // of the final Codex turn/start.params.input after history assembly.
    const coordinatorEntries = await reportEntries(workspace.conversationId)
    const localCoordinatorEntryIds = coordinatorEntries.filter(row => row.body.includes(privateAnswer)).map(row => row.id)
    await info.attach('Promptul nativ și jurnalele locale ale Misiunii', {
      body: Buffer.from(JSON.stringify({
        policy, workerRunId, wakeRunId: wake.runId, workerConversationId: worker.conversationId, link,
        workerEntryIds: (await exactWorkerRows()).map(row => row.id),
        coordinatorLocalJournal: { matchingEntryIds: localCoordinatorEntryIds },
        providerInput: { observed: false, reason: 'CLI-ul simulat nu atestă textul complet din turn/start.params.input.' },
      })),
      contentType: 'application/json',
    })
    return 'Promptul nativ păstrează starea și linkul fără răspunsul workerului. Jurnalul workerului păstrează răspunsul exact.'
  })
})
