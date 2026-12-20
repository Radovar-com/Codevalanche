import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect } from '../fixtures/installed.ts'
import { assertFixtureRun, attachMissionFault, externalCall, startMultiWorkerFault } from '../fixtures/missions-T413-T417.ts'
import { assertPlainPath } from '../lib/report-files.mjs'
import { api, journey, readRun, send } from '../lib/user-journeys.ts'
import { coordinatorComposer } from '../lib/mission-journey.ts'

const code = 'T417'
const titles = ['QA T417 worker A', 'QA T417 worker B']
const result = 'MISSION_FIXTURE_QUESTION_ANSWERED'
const waitingMarker = '[codevalanche:missions.agentWaiting]'
const questionId = 'codex_fixture-question'
const answers = { question_1: { selectedOptionIds: ['option_1'] } }

type InboxRow = { id: number; agentId: string; deliveredRunId: string | null; deliveredAtMs: number | null; isResult: number }

function readInbox(database: string, workspaceId: string, agents: [string, string]) {
  const connection = new DatabaseSync(database, { readOnly: true })
  try {
    connection.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;')
    // The witness keeps identities and receipt fields, never the inbox body.
    return connection.prepare(`
      SELECT id, kind AS agentId, delivered_run_id AS deliveredRunId, delivered_at_ms AS deliveredAtMs,
             CASE WHEN instr(body, ?) > 0 THEN 1 ELSE 0 END AS isResult
      FROM missions_inbox
      WHERE workspace_id = ? AND recipient = 'coordinator' AND kind IN (?, ?)
      ORDER BY id
    `).all(result, workspaceId, ...agents) as unknown as InboxRow[]
  } finally { connection.close() }
}

test('T417 @P2 — Coordonatorul blocat păstrează ambele treziri până la următoarea tură', async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, 'Cât coordonatorul tace, două rezultate se păstrează în inbox. Următoarea tură primește exact acele două intrări.', async () => {
    const c = await startMultiWorkerFault(app, code, titles)
    const agentIds: [string, string] = [c.tasks[0]!.assignmentId, c.tasks[1]!.assignmentId]
    const live = await assertPlainPath(path.join(app.profileRoot, 'live'))
    const db = await assertPlainPath(path.join(live, 'codevalanche-store', 'codevalanche.db'))
    expect((await fs.lstat(db)).isFile()).toBe(true)
    const dbReal = await fs.realpath(db)
    expect(path.relative(await fs.realpath(live), dbReal).split(path.sep)).toEqual(['codevalanche-store', 'codevalanche.db'])
    const inbox = () => readInbox(dbReal, c.workspace.id, agentIds)
    await expect.poll(async () => (await c.overview()).tasks!.map(task => task.state),
      { timeout: 30_000 }).toEqual(['waiting_on_you', 'waiting_on_you'])

    const workers = await Promise.all(c.tasks.map(async task => {
      const history = await c.agentHistory(task.conversationId)
      expect(history).toHaveLength(1)
      const runId = history[0]!.runId
      const native = await readRun(app, runId)
      assertFixtureRun(native, c.workspace.id, task.conversationId)
      expect(native.state?.status).toBe('waiting_user_input')
      expect(native.state?.pendingUserQuestion).toMatchObject({ requestId: questionId, status: 'waiting' })
      const requests = native.events?.filter(event => event.kind === 'user_question.requested') ?? []
      expect(requests).toHaveLength(1)
      expect(requests[0]!.payload).toMatchObject({ requestId: questionId })
      return { task, runId, requestSeq: requests[0]!.seq }
    }))

    // Drain the initial waiting notices first. Only completed-worker results
    // may be pending while the coordinator's later silent turn is running.
    await expect.poll(() => inbox().filter(row => row.isResult === 0 && row.deliveredRunId && row.deliveredAtMs !== null).length,
      { timeout: 30_000 }).toBe(2)
    await expect.poll(async () => {
      const rows = await c.coordinatorHistory()
      return (await Promise.all(rows.map(row => readRun(app, row.runId)))).every(run => run.state?.status === 'finished')
    }, { timeout: 30_000 }).toBe(true)

    const before = (await c.coordinatorHistory()).map(row => row.runId)
    const blocked = await send(app, c.workspace, 'Run QA_T417_COORD_BLOCK and remain silent.', coordinatorComposer(app))
    expect(before).not.toContain(blocked)
    await expect.poll(async () => (await c.journal()).filter(row => row.type === 'turn' && row.mode === 'silent').length,
      { timeout: 20_000 }).toBe(1)
    const blockedRun = await readRun(app, blocked)
    assertFixtureRun(blockedRun, c.workspace.id, c.workspace.conversationId)
    expect(blockedRun.state?.status).toBe('running')
    expect(externalCall(blockedRun).input).toMatchObject({ displayPrompt: 'Run QA_T417_COORD_BLOCK and remain silent.' })
    expect(inbox().filter(row => row.isResult === 1)).toEqual([])

    await Promise.all(workers.map(async ({ runId, requestSeq }) => {
      const response = await api(app, '/api/codevalanche-desktop/agent/runs/' + encodeURIComponent(runId) + '/question', 'POST', {
        id: 'req_question_' + randomUUID(), requestId: questionId, answers,
        expectedRequestEventRef: 'native-request:' + runId + ':' + requestSeq, expectedRequestRevision: requestSeq,
      })
      expect(response.runId).toBe(runId)
    }))
    await expect.poll(async () => (await c.overview()).tasks!.map(task => task.state),
      { timeout: 30_000 }).toEqual(['done_not_verified', 'done_not_verified'])
    for (const { runId, task } of workers) {
      const native = await readRun(app, runId)
      assertFixtureRun(native, c.workspace.id, task.conversationId)
      expect(native.state?.status).toBe('finished')
      expect(externalCall(native).output).toMatchObject({ assistantMessage: result })
    }
    const rowBody = ({ task, runId }: typeof workers[number], body: string) =>
      'From ' + task.title + ' (' + task.conversationId + '), run ' + runId + ':\n\n' + body
    const expectedRows = workers.flatMap(worker => [rowBody(worker, waitingMarker), rowBody(worker, result)]).sort()
    await expect.poll(async () => (await c.report()).map(row => row.body).sort(), { timeout: 20_000 }).toEqual(expectedRows)
    expect((await readRun(app, blocked)).state?.status).toBe('running')
    expect((await c.coordinatorHistory()).map(row => row.runId).sort()).toEqual([...before, blocked].sort())
    const pending = inbox().filter(row => row.isResult === 1)
    expect(pending).toHaveLength(2)
    expect(pending.map(row => row.agentId).sort()).toEqual([...agentIds].sort())
    expect(pending.every(row => row.deliveredRunId === null && row.deliveredAtMs === null)).toBe(true)

    // The QA coordinator's silent turn is stopped, letting the engine drive
    // the next real coordinator turn with both already-durable results.
    const stopped = await api(app, '/api/codevalanche-desktop/agent/runs/' + encodeURIComponent(blocked) + '/cancel', 'POST', {
      id: 'req_cancel_' + randomUUID(), reason: 'user', autoCancelIfSafe: true,
    })
    expect(stopped.runId).toBe(blocked)
    await expect.poll(async () => (await readRun(app, blocked)).state?.status, { timeout: 30_000 }).toBe('cancelled')
    const delivered = () => inbox().filter(row => row.isResult === 1)
    await expect.poll(() => delivered().filter(row => row.deliveredRunId && row.deliveredAtMs !== null).length,
      { timeout: 30_000 }).toBe(2)
    const receipts = delivered()
    expect(receipts.map(row => row.id)).toEqual(pending.map(row => row.id))
    const wakeRunId = receipts[0]!.deliveredRunId!
    expect(receipts.map(row => row.deliveredRunId)).toEqual([wakeRunId, wakeRunId])
    expect([...before, blocked]).not.toContain(wakeRunId)
    await expect.poll(async () => (await readRun(app, wakeRunId)).state?.status, { timeout: 30_000 }).toBe('finished')
    const wake = await readRun(app, wakeRunId)
    assertFixtureRun(wake, c.workspace.id, c.workspace.conversationId)
    const input = externalCall(wake).input as { displayPrompt?: string }
    if (typeof input.displayPrompt !== 'string') throw new Error('Tura de trezire nu are prompt nativ.')
    for (const { task } of workers) {
      const section = 'Agent "' + task.title + '" (id ' + task.assignmentId + ', codevalanche://conversation/' + task.conversationId + ') finished its turn.'
      expect(input.displayPrompt.split(section)).toHaveLength(2)
    }
    expect(input.displayPrompt.split(result)).toHaveLength(3)
    expect((await c.coordinatorHistory()).map(row => row.runId).sort()).toEqual([...before, blocked, wakeRunId].sort())
    const rows = await c.report()
    expect(rows.map(row => row.body).sort()).toEqual(expectedRows)
    expect(new Set(rows.map(row => row.id)).size).toBe(4)
    await attachMissionFault(info, c, { blocked, pending, receipts, wakeRunId, rowIds: rows.map(row => row.id) })
    return 'Ambele rezultate au rămas în inbox cât coordonatorul tăcea. Exact aceleași două intrări au fost livrate o singură dată în următoarea tură.'
  })
})
