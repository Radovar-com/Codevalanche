import fs from 'node:fs/promises'
import path from 'node:path'
import { expect, type TestInfo } from '@playwright/test'
import { sanitizeCodevalancheModelPickerTestId } from '../../app/studio/_components/codevalancheStudioModelPickerGroups'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids.ts'
import type { ProjectsOverviewView } from '../../lib/projects/codevalancheProjectsView.ts'
import type { InstalledApp } from '../lib/installed-app.ts'
import { readCoordinatorMissionRows } from '../lib/mission-journey.ts'
import { missionScenarioDirectory } from '../lib/mission-scenario.mjs'
import { assertPlainPath, runEnvironment } from '../lib/report-files.mjs'
import { api, createProjectThroughUI, history, ownedPath, readRun, send } from '../lib/user-journeys.ts'

type Code = 'T411'
type Task = NonNullable<ProjectsOverviewView['tasks']>[number]
type Run = Awaited<ReturnType<typeof readRun>>
type Receipt = {
  type: 'ready' | 'completed'
  slot: number
  pid: number
  seq: number
  turnId: string
  atMs: number
}
const slots = [1, 2, 3, 4, 5, 6, 7, 8]
const title = (code: Code, slot: number) => 'QA ' + code + ' worker ' + slot
const instructions = (code: Code, slot: number) => 'QA_' + code + '_WORKER_' + slot + '. Wait for the fixture gate.'
const marker = (code: Code, slot: number) => 'QA_' + code + '_RESULT_' + slot
const polling = { timeout: 35_000, intervals: [100, 250, 500] }
const offeredModel = 'codex:playlist-missions'
const fixtureConnection = 'cvconn_00000401-0000-4000-8000-000000000401'

async function readReceipts(directory: string, runId: string, code: Code) {
  const receipts: Receipt[] = []
  for (const entry of await fs.readdir(await assertPlainPath(directory), { withFileTypes: true })) {
    const match = /^t404-witness-([1-9]\d*)\.jsonl$/u.exec(entry.name)
    if (!match) continue
    if (!entry.isFile()) throw new Error(code + ': fișier de chitanțe neobișnuit.')
    const file = await assertPlainPath(path.join(directory, entry.name))
    if ((await fs.stat(file)).size > 64 * 1024) throw new Error(code + ': jurnal de chitanțe prea mare.')
    const lines = (await fs.readFile(file, 'utf8')).split('\n').slice(0, -1)
    for (const [index, line] of lines.entries()) {
      let row
      try { row = JSON.parse(line) }
      catch { throw new Error(code + ': chitanță CLI invalidă.') }
      if (row?.schema !== 'CODEVALANCHE_PLAYLIST_T404_WITNESS_V1' || row.runId !== runId || row.scenarioId !== code
          || row.pid !== Number(match[1]) || row.seq !== index + 1 || !Number.isSafeInteger(row.atMs) || row.atMs <= 0
          || !/^[a-z0-9_-]{1,128}$/iu.test(row.turnId ?? '') || row.role !== 'worker' || !slots.includes(row.slot)
          || !['ready', 'completed'].includes(row.type)) {
        throw new Error(code + ': chitanța nu aparține workerului și rulării QA.')
      }
      const expectedMarkers = row.type === 'completed' ? [marker(code, row.slot)] : []
      expect(row.markers).toEqual(expectedMarkers)
      const { type, slot, pid, seq, turnId, atMs } = row
      receipts.push({ type, slot, pid, seq, turnId, atMs })
    }
  }
  for (const type of ['ready', 'completed']) {
    const observed = receipts.filter(row => row.type === type).map(row => row.slot)
    expect(new Set(observed).size, code + ': chitanță duplicată pentru ' + type).toBe(observed.length)
  }
  return receipts
}

async function releaseWorker(directory: string, slot: number) {
  const file = await assertPlainPath(path.join(directory, 'release-worker-' + slot))
  const atMs = Date.now()
  await fs.writeFile(file, '', { flag: 'wx' })
  return atMs
}

async function selectFixture(app: InstalledApp) {
  const trigger = app.page.getByTestId(ids.modelTrigger).filter({ visible: true })
  await expect(trigger).toHaveCount(1)
  await trigger.click()
  const all = app.page.getByTestId(ids.allModels)
  if (await all.isVisible()) await all.click()
  const configured = app.page.getByTestId(ids.configuredModel('codex', fixtureConnection, offeredModel))
  const explicit = app.page.getByTestId('codevalanche-model-picker-option-' + sanitizeCodevalancheModelPickerTestId(offeredModel))
  await expect(configured.or(explicit).first()).toBeVisible()
  await (await configured.isVisible() ? configured : explicit).click()
  await expect(app.page.getByTestId(ids.modelMenu)).not.toBeVisible()
}

function externalCalls(run: Run) {
  return run.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
}

function eventTime(run: Run, kind: 'run.started' | 'run.finished') {
  const events = (run.events ?? []).filter(event => event.kind === kind)
  expect(events).toHaveLength(1)
  const atMs = Date.parse(events[0]!.ts)
  expect(Number.isFinite(atMs)).toBe(true)
  return atMs
}

function completedTurnIds(run: Run) {
  return (run.events ?? []).flatMap(event => {
    if (event.kind !== 'evidence.added') return []
    const payload = event.payload as { kind?: unknown; content?: unknown }
    if (payload.kind !== 'stream_json' || typeof payload.content !== 'string') return []
    let frame
    try { frame = JSON.parse(payload.content) } catch { return [] }
    return frame?.schema === 'codevalanche.harness_semantic_event.v1' && frame.raw?.type === 'turn/completed'
      && frame.raw.turn?.status === 'completed' && typeof frame.raw.turn.id === 'string'
      ? [frame.raw.turn.id as string] : []
  })
}

function workerSlot(code: Code, task: Task) {
  const slot = slots.find(candidate => title(code, candidate) === task.title)
  if (!slot) throw new Error(code + ': Overview a prezentat un agent neașteptat.')
  return slot
}

function taskShape(code: Code, tasks: Task[]) {
  return tasks.map(task => ({ slot: workerSlot(code, task), state: task.state })).sort((a, b) => a.slot - b.slot)
}

function expectedShape(released: number, started: number) {
  return slots.map(slot => ({ slot, state: slot <= released ? 'done_not_verified' : slot <= started ? 'working' : 'queued' }))
}

export async function runMissionQueueCase(app: InstalledApp, info: TestInfo, code: Code) {
  const run = runEnvironment()
  expect(app.missionScenario).toBe(code)
  expect(path.resolve(app.profileRoot)).toBe(path.resolve(run.profileRoot))
  expect(await app.pulse()).toMatchObject({ testMode: true, pid: app.pid, runId: run.runId, profile: app.profileName,
    missionScenario: code, missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1' })
  const directory = await assertPlainPath(missionScenarioDirectory(run, code))
  const witness = () => readReceipts(directory, run.runId, code)

  const name = await createProjectThroughUI(app, code)
  const location = new URL(app.page.url())
  const id = location.searchParams.get('workspaceId')
  const conversationId = location.searchParams.get('conversationId')
  if (!id || !conversationId) throw new Error(code + ': lipsește identitatea misiunii QA.')
  const projects = (await api(app, '/api/codevalanche/workspaces')).workspaces as { id: string; name: string; rootDir: string }[]
  const matches = projects.filter(project => project.id === id && project.name === name)
  expect(matches).toHaveLength(1)
  const workspace = { id, conversationId, rootDir: matches[0]!.rootDir }
  const projectRoot = await fs.realpath(await ownedPath(app, workspace.rootDir))
  await selectFixture(app)

  const route = '/api/codevalanche/workspaces/' + encodeURIComponent(id) + '/projects'
  const getTasks = async () => {
    const { view } = await api(app, route + '?view=overview') as { view: ProjectsOverviewView }
    expect(view.coordinatorConversationId).toBe(conversationId)
    return view.tasks ?? []
  }
  const useWorktrees = async () => {
    const { state, presentation } = await api(app, route)
    expect(presentation.settings.capabilities.worktreesSupported).toBe(true)
    const { revision } = state.project.settings
    const updated = await api(app, route, 'POST', { action: 'settings', expectedSettingsRevision: revision,
      patch: { useWorktrees: true } })
    expect(updated.state.project.settings).toMatchObject({ revision: revision + 1, useWorktrees: true, localAccess: true })
    expect(updated.state.project.settings).not.toHaveProperty('maxParallel')
  }
  const status = async (runId: string) => (await readRun(app, runId)).state?.status
  const initial = await send(app, workspace, 'Initialize QA ' + code + ' without delegating.')
  await expect.poll(() => status(initial), polling).toBe('finished')
  await useWorktrees()
  const delegation = await send(app, workspace, 'Run QA_DELEGATE_' + code + ' with all eight declared workers.')
  await expect.poll(() => status(delegation), polling).toBe('finished')

  const identities = new Map<number, { assignmentId: string; conversationId: string }>()
  const workers = new Map<number, { runId: string; startedAt: number; checkout: string }>()
  const checkpoints: object[] = []

  async function checkpoint(released: number, started: number) {
    const expected = expectedShape(released, started)
    await expect.poll(async () => {
      const receipts = await witness()
      return {
        tasks: taskShape(code, await getTasks()),
        ready: receipts.filter(row => row.type === 'ready').map(row => row.slot).sort(),
        completed: receipts.filter(row => row.type === 'completed').map(row => row.slot).sort(),
      }
    }, { ...polling, message: code + ': toți agenții pornesc fără limită; după ' + released + ' eliberări' })
      .toEqual({ tasks: expected, ready: slots.slice(0, started), completed: slots.slice(0, released) })

    const tasks = await getTasks()
    expect(taskShape(code, tasks)).toEqual(expected)
    await Promise.all(tasks.map(async task => {
      const slot = workerSlot(code, task)
      expect(task.assignmentId).toBeTruthy()
      expect(task.conversationId).not.toBe(conversationId)
      const identity = { assignmentId: task.assignmentId, conversationId: task.conversationId }
      if (identities.has(slot)) expect(identity).toEqual(identities.get(slot))
      else identities.set(slot, identity)
      const runs = await history(app, { ...workspace, conversationId: task.conversationId })
      if (task.state === 'queued') {
        expect(runs).toEqual([])
        return
      }
      expect(runs).toHaveLength(1)
      const runId = runs[0]!.runId
      const native = await readRun(app, runId)
      expect(native.state?.workspace).toMatchObject({ id, conversationId: task.conversationId })
      expect(native.state?.status).toBe(task.state === 'working' ? 'running' : 'finished')
      const calls = externalCalls(native)
      expect(calls.map(call => call.status)).toEqual([task.state === 'working' ? 'running' : 'resolved'])
      const input = calls[0]!.input as { workspaceRoot?: unknown; displayPrompt?: unknown }
      expect(input.displayPrompt).toBe(instructions(code, slot))
      if (task.state === 'done_not_verified') expect(calls[0]!.output).toMatchObject({ assistantMessage: marker(code, slot) })
      if (typeof input.workspaceRoot !== 'string') throw new Error(code + ': tura nu atestă checkout-ul QA.')
      const checkout = await fs.realpath(await ownedPath(app, input.workspaceRoot))
      expect(path.dirname(checkout)).toBe(path.join(projectRoot, '.creator-worktrees'))
      const gitFile = await assertPlainPath(path.join(checkout, '.git'))
      expect((await fs.lstat(gitFile)).isFile()).toBe(true)
      const identityRun = { runId, startedAt: eventTime(native, 'run.started'), checkout }
      if (workers.has(slot)) expect(identityRun).toEqual(workers.get(slot))
      else workers.set(slot, identityRun)
    }))
    expect(new Set([...identities.values()].map(value => value.assignmentId)).size).toBe(8)
    expect(new Set([...identities.values()].map(value => value.conversationId)).size).toBe(8)
    expect(new Set([...workers.values()].map(value => value.runId)).size).toBe(started)
    expect(new Set([...workers.values()].map(value => value.checkout.toLowerCase())).size).toBe(started)
    const receipts = await witness()
    const ready = receipts.filter(row => row.type === 'ready')
    expect(new Set(ready.map(row => row.pid)).size).toBe(started)
    expect(new Set(ready.map(row => row.turnId)).size).toBe(started)
    for (const row of ready) expect(row.atMs).toBeGreaterThanOrEqual(workers.get(row.slot)!.startedAt)
    checkpoints.push({ released, started, tasks: expected, workerRunIds: [...workers].map(([slot, value]) => ({ slot, runId: value.runId })) })
  }

  // Fără limită de agenți (regula nativă): toți cei opt pornesc odată, fără coadă.
  const started = slots.length
  await checkpoint(0, started)

  for (const slot of slots) {
    const worker = workers.get(slot)
    if (!worker) throw new Error(code + ': workerul ' + slot + ' nu a fost admis înainte de eliberare.')
    const signalAt = await releaseWorker(directory, slot)
    await checkpoint(slot, started)
    const receipts = await witness()
    const ready = receipts.find(row => row.type === 'ready' && row.slot === slot)
    const complete = receipts.find(row => row.type === 'completed' && row.slot === slot)
    expect(complete).toMatchObject({ pid: ready?.pid, turnId: ready?.turnId })
    expect(complete!.atMs).toBeGreaterThanOrEqual(signalAt)
    const finished = await readRun(app, worker.runId)
    expect(completedTurnIds(finished)).toEqual([complete!.turnId])
    expect(eventTime(finished, 'run.finished')).toBeGreaterThanOrEqual(worker.startedAt)
  }

  const expectedBodies = slots.map(slot => {
    const identity = identities.get(slot)!
    return 'From ' + title(code, slot) + ' (' + identity.conversationId + '), run ' + workers.get(slot)!.runId + ':\n\n' + marker(code, slot)
  }).sort()
  await expect.poll(async () => (await readCoordinatorMissionRows(app, workspace)).map(row => row.body).sort(), polling)
    .toEqual(expectedBodies)
  const report = await readCoordinatorMissionRows(app, workspace)
  expect(new Set(report.map(row => row.id)).size).toBe(8)
  await info.attach('Admiterea FIFO, turele native și rezultatele workerilor', {
    body: Buffer.from(JSON.stringify({ initial, delegation, checkpoints, receipts: await witness(),
      workerRows: report.map(row => row.id) }, null, 2)),
    contentType: 'application/json',
  })
}
