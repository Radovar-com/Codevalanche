import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect } from '../fixtures/installed.ts'
import { readCoordinatorMissionRows, startSimulatedMission } from '../lib/mission-journey.ts'
import { startMultiWorkerFault } from '../fixtures/missions-T413-T417.ts'
import { missionScenarioDirectory } from '../lib/mission-scenario.mjs'
import { assertPlainPath } from '../lib/report-files.mjs'
import { api, history, journey, readRun } from '../lib/user-journeys.ts'

const code = 'T410'
const workerTitle = 'QA T410 result worker'
const questionId = 'codex_fixture-question'
const result = 'MISSION_FIXTURE_QUESTION_ANSWERED'
const waiting = '[codevalanche:missions.agentWaiting]'
type Post = { messageId: string }
type Wake = { id: number; deliveredRunId: string | null; deliveredAtMs: number | null }

function readReceipts(db: string, workspaceId: string, agentId: string, workerRunId: string, marker: string) {
  const reader = new DatabaseSync(db, { readOnly: true })
  try {
    reader.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;')
    const posts = reader.prepare(`
      SELECT message_id AS messageId FROM missions_posts
      WHERE workspace_id = ? AND agent_id = ? AND run_id = ? AND kind = 'result'
    `).all(workspaceId, agentId, workerRunId) as unknown as Post[]
    const wakes = reader.prepare(`
      SELECT id, delivered_run_id AS deliveredRunId, delivered_at_ms AS deliveredAtMs
      FROM missions_inbox WHERE workspace_id = ? AND recipient = 'coordinator'
        AND kind = ? AND instr(body, ?) > 0 ORDER BY id
    `).all(workspaceId, agentId, marker) as unknown as Wake[]
    return { posts, wakes }
  } finally { reader.close() }
}

async function readBarrier(receipt: string) {
  try {
    const checked = await assertPlainPath(receipt)
    const stat = await fs.lstat(checked)
    if (!stat.isFile() || stat.size > 4096) throw new Error('Chitanța barierei T410 este invalidă.')
    return JSON.parse(await fs.readFile(checked, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

test('T410 @P2 — Crashul între rândul de chat și chitanță nu dublează rezultatul și nu pierde trezirea', async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, 'Oprirea forțată are loc la bariera QA, după rândul durabil și înainte de chitanță. Recuperarea păstrează rândul unic și livrează o singură trezire.', async () => {
    // Keep the shared-folder baseline and allow a separate diagnostic for the
    // crash boundary after admitting the worker into its own checkout.
    const separateCheckout = process.env.PLAYLIST_T410_SEPARATE_CHECKOUT === '1'
    const mission = separateCheckout
      ? await startMultiWorkerFault(app, code, [workerTitle]).then(value => ({ ...value, worker: value.tasks[0]! }))
      : await startSimulatedMission(app, code, workerTitle)
    const { run, workspace, worker, overview } = mission
    if (separateCheckout) info.annotations.push({ type: 'setup', description: 'Variantă T410 cu checkout separat pentru worker.' })
    expect([3, 4]).toContain(run.lane?.number)
    expect(path.resolve(app.profileRoot).toLowerCase()).toBe(path.resolve(run.profileRoot).toLowerCase())
    await expect.poll(async () => (await overview())?.tasks?.[0]?.state, { timeout: 30_000 }).toBe('waiting_on_you')
    const workerScope = { ...workspace, conversationId: worker.conversationId }
    const attempts = await history(app, workerScope)
    expect(attempts).toHaveLength(1)
    const workerRunId = attempts[0]!.runId
    const native = await readRun(app, workerRunId)
    expect(native.state?.status).toBe('waiting_user_input')
    if (separateCheckout) {
      const tool = native.state?.toolCalls.find(row => row.capabilityId === 'external_agent.run')
      const checkout = (tool?.input as { workspaceRoot?: string } | undefined)?.workspaceRoot
      expect(checkout).toBeTruthy()
      expect(path.relative(workspace.rootDir, checkout!).split(path.sep)).toEqual(['.creator-worktrees', expect.stringMatching(/^[A-Za-z0-9._-]+$/u)])
    }
    expect(native.state?.workspace).toMatchObject({ id: workspace.id, conversationId: worker.conversationId })
    expect(native.state?.engine?.modelChoice).toMatchObject({ modelId: 'playlist-missions', harnessId: 'codex' })
    expect(native.state?.pendingUserQuestion).toMatchObject({ requestId: questionId, status: 'waiting' })
    const requests = native.events?.filter(event => event.kind === 'user_question.requested') ?? []
    expect(requests).toHaveLength(1)
    expect(requests[0]!.payload).toMatchObject({ requestId: questionId })

    const live = await assertPlainPath(path.join(app.profileRoot, 'live'))
    const db = await assertPlainPath(path.join(live, 'codevalanche-store', 'codevalanche.db'))
    expect((await fs.lstat(db)).isFile()).toBe(true)
    const dbReal = await fs.realpath(db)
    expect(path.relative(await fs.realpath(live), dbReal).split(path.sep)).toEqual(['codevalanche-store', 'codevalanche.db'])
    const durable = (marker = result) => readReceipts(dbReal, workspace.id, worker.assignmentId, workerRunId, marker)
    const heading = 'From ' + workerTitle + ' (' + worker.conversationId + '), run ' + workerRunId + ':\n\n'
    const report = () => readCoordinatorMissionRows(app, workspace)
    await expect.poll(async () => (await report()).map(row => row.body), { timeout: 20_000 }).toEqual([heading + waiting])
    const waitingWake = () => durable('is waiting for the owner').wakes[0]?.deliveredRunId
    await expect.poll(waitingWake, { timeout: 20_000 }).toMatch(/^run_missions_/u)
    const waitingWakeRunId = waitingWake()!
    await expect.poll(async () => (await readRun(app, waitingWakeRunId)).state?.status,
      { timeout: 20_000 }).toBe('finished')
    expect(durable()).toEqual({ posts: [], wakes: [] })

    const before = await app.pulse()
    expect(before).toMatchObject({ testMode: true, pid: app.pid, runId: run.runId, missionScenario: code,
      missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1' })
    const target = { runId: run.runId, pid: before.pid, workspaceId: workspace.id,
      coordinatorConversationId: workspace.conversationId, workerConversationId: worker.conversationId, workerRunId }
    const directory = missionScenarioDirectory(run, code)
    const arm = await assertPlainPath(path.join(directory, 'hold-after-chat.json'))
    const receipt = path.join(directory, 'held-after-chat.json')
    expect(await readBarrier(receipt)).toBeNull()
    await fs.writeFile(arm, JSON.stringify({ schema: 'CODEVALANCHE_PLAYLIST_T410_ARM_V1', ...target }) + '\n', { flag: 'wx' })
    const seq = requests[0]!.seq
    const answered = await api(app, '/api/codevalanche-desktop/agent/runs/' + encodeURIComponent(workerRunId) + '/question', 'POST', {
      id: 'req_question_' + randomUUID(), requestId: questionId, answers: { question_1: { selectedOptionIds: ['option_1'] } },
      expectedRequestEventRef: 'native-request:' + workerRunId + ':' + seq, expectedRequestRevision: seq,
    })
    expect(answered).toMatchObject({ ok: true, runId: workerRunId })

    const barrierIdentity = { schema: 'CODEVALANCHE_PLAYLIST_T410_HELD_V1', phase: 'chat_posted_before_receipt', ...target }
    await expect.poll(() => readBarrier(receipt), { timeout: 20_000 }).toMatchObject(barrierIdentity)
    const held = await readBarrier(receipt)
    expect(held.messageId).toMatch(/^agent-coordination:missions:[a-f0-9]{32}$/u)
    const beforeCrash = await report()
    expect(beforeCrash.map(row => row.body)).toEqual([heading + waiting, heading + result])
    expect(beforeCrash[1]!.id).toBe('message:' + held.messageId)
    expect(durable()).toEqual({ posts: [], wakes: [] })
    await expect.poll(async () => (await readRun(app, workerRunId)).state?.status,
      { timeout: 10_000 }).toBe('finished')
    expect((await app.pulse()).pid).toBe(held.pid)

    const beforeBirth = app.startedAt
    await app.terminateForTest()
    await expect(app.waitForExit(15_000)).rejects.toThrow(/anormal/u)
    const stopped = app.lifecycleSnapshot()
    expect(stopped).toMatchObject({ pid: held.pid, mainRunning: false })
    const afterCrash = durable()
    expect(afterCrash).toEqual({ posts: [], wakes: [] })
    await app.recoverAfterCrash()
    expect(app.startedAt).toBeGreaterThan(beforeBirth)
    expect(await app.pulse()).toMatchObject({ testMode: true, runId: run.runId, profile: before.profile, missionScenario: code })

    await expect.poll(() => durable().wakes.filter(wake => wake.deliveredAtMs !== null && wake.deliveredRunId !== null).length,
      { timeout: 30_000 }).toBe(1)
    const committed = durable()
    expect(committed.posts).toEqual([{ messageId: held.messageId }])
    expect(committed.wakes).toHaveLength(1)
    const wakeRunId = committed.wakes[0]!.deliveredRunId!
    expect([workerRunId, waitingWakeRunId]).not.toContain(wakeRunId)
    await expect.poll(async () => (await readRun(app, wakeRunId)).state?.status, { timeout: 30_000 }).toBe('finished')
    const wake = await readRun(app, wakeRunId)
    expect(wake.state?.workspace).toMatchObject({ id: workspace.id, conversationId: workspace.conversationId })
    const calls = wake.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
    expect(calls).toHaveLength(1)
    const input = calls[0]!.input as { displayPrompt?: string }
    expect(input.displayPrompt?.split(result)).toHaveLength(2)
    expect((await history(app, workerScope)).map(row => row.runId)).toEqual([workerRunId])
    expect(await report()).toEqual(beforeCrash)
    expect(durable()).toEqual(committed)

    const file = await assertPlainPath(info.outputPath('T410-crash-witness.json'))
    await fs.writeFile(file, JSON.stringify({ held, stopped, restartedPid: app.pid, workerRunId, waitingWakeRunId, afterCrash, committed, wakeRunId,
      reportRowIds: beforeCrash.map(row => row.id) }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Bariera, crashul și chitanța de trezire', { path: file, contentType: 'application/json' })
    return 'Rândul vizibil înaintea crashului a rămas unic. Recuperarea a scris o singură chitanță și a livrat o singură trezire.'
  })
})
