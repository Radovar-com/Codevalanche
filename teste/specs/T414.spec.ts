import { startMultiWorkerFault } from '../fixtures/missions-T413-T417.ts'
import { createHash } from 'node:crypto'
import { test, expect } from '../fixtures/installed.ts'
import { coordinatorComposer, readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { history, journey, readRun, response, send } from '../lib/user-journeys.ts'
import { createCodevalancheAgentProtocolRequestId } from '../../lib/agent/codevalancheAgentProtocolClient.ts'

const code = 'T414'
const workerTitle = 'QA T414 correction worker'
const correction = 'QA_T414_CORRECTION\nUse  the corrected input.'
const release = 'QA_T414_RELEASE'
const accepted = 'QA_T414_TOOL_STEERED'
const executed = 'QA_T414_WORKER_EXECUTED_ONCE'

function evidence(result: Awaited<ReturnType<typeof readRun>>, kind: 'artifact' | 'stream_json') {
  return (result.events ?? []).flatMap(event => {
    if (event.kind !== 'evidence.added') return []
    const payload = event.payload as { kind?: string; content?: unknown }
    if (payload.kind !== kind || typeof payload.content !== 'string') return []
    try { return [JSON.parse(payload.content)] } catch { return [] }
  })
}

const externalCalls = (result: Awaited<ReturnType<typeof readRun>>) =>
  result.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []

const nativeTurns = (result: Awaited<ReturnType<typeof readRun>>, type: 'turn/started' | 'turn/completed') =>
  evidence(result, 'stream_json').filter(frame =>
    frame?.schema === 'codevalanche.harness_semantic_event.v1' && frame.raw?.type === type)
    .map(frame => frame.raw.turn)

test('T414 @P2 — Corecția coordonatorului este executată o singură dată în tura activă', async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, 'CLI-ul coordonatorului apelează unealta reală. Workerul confirmă și execută mesajul exact în tura curentă.', async () => {
    const separateCheckout = process.env.PLAYLIST_T414_SEPARATE_CHECKOUT === '1'
    const mission = separateCheckout
      ? await startMultiWorkerFault(app, code, [workerTitle]).then(value => ({ ...value, worker: value.tasks[0]! }))
      : await startSimulatedMission(app, code, workerTitle)
    const { run, workspace, worker, overview } = mission
    if (separateCheckout) info.annotations.push({ type: 'setup', description: 'Variantă T414 cu checkout separat pentru worker.' })
    const workerScope = { ...workspace, conversationId: worker.conversationId }
    const workerHistory = () => history(app, workerScope)
    const liveTurns = async () => (await readMissionJournal(run, code)).filter(event => event.type === 'turn' && event.mode === 'silent')
    await expect.poll(async () => (await liveTurns()).length, { timeout: 25_000 }).toBe(1)
    const [turn] = await liveTurns()
    if (!turn?.turnId) throw new Error('Jurnalul fixture-ului nu confirmă ID-ul turei.')
    const turnId = turn.turnId
    const workerRuns = await workerHistory()
    expect(workerRuns).toHaveLength(1)
    const workerRunId = workerRuns[0]!.runId
    await expect.poll(async () => nativeTurns(await readRun(app, workerRunId), 'turn/started'),
      { timeout: 20_000 }).toEqual([expect.objectContaining({ id: turnId })])
    const live = await readRun(app, workerRunId)
    expect(live.state?.workspace).toMatchObject({ id: workspace.id, conversationId: worker.conversationId })
    expect(live.state?.status).toBe('running')
    expect((await overview())?.tasks?.[0]).toMatchObject({ assignmentId: worker.assignmentId, state: 'working' })

    const coordinatorRuns = await history(app, workspace)
    expect(coordinatorRuns).toHaveLength(separateCheckout ? 2 : 1)
    for (const run of coordinatorRuns) {
      await expect.poll(async () => (await readRun(app, run.runId)).state?.status,
        { timeout: 20_000 }).toBe('finished')
    }
    const correctionRunId = await send(app, workspace, 'QA_T414_SEND_CORRECTION', coordinatorComposer(app))
    await expect.poll(async () => (await readRun(app, correctionRunId)).state?.status, { timeout: 30_000 }).toBe('finished')
    const coordinator = await readRun(app, correctionRunId)
    const coordinatorCalls = externalCalls(coordinator)
    expect(coordinatorCalls.map(call => call.status)).toEqual(['resolved'])
    expect(coordinatorCalls[0]!.output).toMatchObject({ assistantMessage: accepted })

    // The fixture only reports TOOL_STEERED after an actual tool result with
    // the live-delivery verdict. Check the independent native delivery receipt.
    const hash = createHash('sha256').update(JSON.stringify({ materials: [], message: correction })).digest('hex')
    const correctionReceipts = async () => evidence(await readRun(app, workerRunId), 'artifact')
      .filter(frame => frame?.format === 'codevalanche.harness_steer_delivered.v1' && frame.provenance?.bodySha256 === hash)
    await expect.poll(async () => (await correctionReceipts()).length, { timeout: 20_000 }).toBe(1)
    expect((await correctionReceipts())[0]).toMatchObject({ source: 'codex_cli', runId: workerRunId, turnId })
    expect((await readRun(app, workerRunId)).state?.status).toBe('running')

    // Release only the fixture, after the production receipt has settled.
    const path = '/api/codevalanche-desktop/agent/runs/' + encodeURIComponent(workerRunId) + '/steer'
    const released = await response(app, path, 'POST', {
      messageId: createCodevalancheAgentProtocolRequestId('req_t414_release'), message: release,
    })
    // Terminal settlement may win the race with the release reply. The next
    // read checks the executed marker from the worker, not the release reply.
    await expect.poll(async () => (await readRun(app, workerRunId)).state?.status, { timeout: 25_000 }).toBe('finished')
    const final = await readRun(app, workerRunId)
    const calls = externalCalls(final)
    expect(calls.map(call => call.status)).toEqual(['resolved'])
    expect(calls[0]!.output).toMatchObject({ assistantMessage: executed })
    expect(nativeTurns(final, 'turn/completed')).toEqual([expect.objectContaining({ id: turnId, status: 'completed' })])

    const heading = 'From ' + workerTitle + ' (' + worker.conversationId + '), run ' + workerRunId + ':\n\n'
    const workerRows = async () => (await readCoordinatorMissionRows(app, workspace)).filter(row =>
      row.body.startsWith('From ' + workerTitle + ' (' + worker.conversationId + '), run '))
    await expect.poll(async () => (await workerRows()).map(row => row.body), { timeout: 20_000 }).toEqual([heading + executed])
    expect((await workerHistory()).map(row => row.runId)).toEqual([workerRunId])
    expect(await correctionReceipts()).toHaveLength(1)
    expect(await liveTurns()).toHaveLength(1)

    await info.attach('Corecția primită și executată în tura activă', {
      body: Buffer.from(JSON.stringify({ correctionRunId, workerRunId, turnId, correctionSha256: hash,
        releaseStatus: released.status, coordinatorRows: (await workerRows()).map(row => row.id) })),
      contentType: 'application/json',
    })
    return 'Corecția exactă a fost acceptată pe ID-ul turei deja active. Workerul a executat-o o dată și a livrat un singur rezultat.'
  })
})
