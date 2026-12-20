import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { sanitizeCodevalancheModelPickerTestId } from '../../app/studio/_components/codevalancheStudioModelPickerGroups'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids.ts'
import type { ProjectsOverviewView } from '../../lib/projects/codevalancheProjectsView.ts'
import { test, expect } from '../fixtures/installed.ts'
import type { InstalledApp } from '../lib/installed-app.ts'
import { readCoordinatorMissionRows } from '../lib/mission-journey.ts'
import { missionScenarioDirectory } from '../lib/mission-scenario.mjs'
import { assertPlainPath, runEnvironment } from '../lib/report-files.mjs'
import { api, createProjectThroughUI, history, journey, ownedPath, readRun, send } from '../lib/user-journeys.ts'

const code = 'T404'
const offeredModel = 'codex:playlist-missions'
const fixtureConnection = 'cvconn_00000401-0000-4000-8000-000000000401'
const slots = [1, 2, 3, 4, 5]
const title = (slot: number) => 'QA T404 worker ' + slot
const marker = (slot: number) => 'QA_T404_RESULT_' + slot
const expectedMarkers = slots.map(marker)
const polling = { timeout: 30_000, intervals: [100, 250, 500] }
const witnessSchema = 'CODEVALANCHE_PLAYLIST_T404_WITNESS_V1'
const gitExec = promisify(execFile)
const externalCalls = (run: Awaited<ReturnType<typeof readRun>>) =>
  run.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
const witnessFile = /^t404-witness-([1-9]\d*)\.jsonl$/u

// Fixture contract: delegate_hold waits after a successful missions_start_agents;
// five barrier_worker turns wait at release-workers, then finish with unique markers.
// release-coordinator ends the occupied turn. Each ready/completed receipt identifies
// the same CLI turn. The wake receipt lists markers in the current wake input, with
// multiplicity, even if the CLI defaults the wake itself to normal mode.
type Witness = {
  schema: typeof witnessSchema
  runId: string
  scenarioId: typeof code
  pid: number
  seq: number
  turnId: string
  atMs: number
} & (
  | { type: 'ready' | 'completed'; role: 'worker'; slot: number }
  | { type: 'ready' | 'completed'; role: 'coordinator' }
  | { type: 'wake'; role: 'coordinator'; markers: string[] }
)
type Gate = 'release-workers' | 'release-coordinator'

async function readWitness(directory: string, runId: string): Promise<Witness[]> {
  const entries = await fs.readdir(await assertPlainPath(directory), { withFileTypes: true })
  const events: Witness[] = []
  for (const entry of entries) {
    const filename = witnessFile.exec(entry.name)
    if (!filename) continue
    if (!entry.isFile()) throw new Error('T404: jurnalul martorului nu este un fișier obișnuit.')
    const file = await assertPlainPath(path.join(directory, entry.name))
    const fileStat = await fs.stat(file)
    if (fileStat.size > 64 * 1024) throw new Error('T404: jurnalul martorului este prea mare.')
    // Polls can see a partially written last line. Read only flushed records.
    const lines = (await fs.readFile(file, 'utf8')).split('\n').slice(0, -1)
    for (const [index, line] of lines.entries()) {
      let row: Witness
      try { row = JSON.parse(line) as Witness }
      catch { throw new Error('T404: chitanța CLI nu este JSON valid.') }
      const identity = row && row.schema === witnessSchema && row.runId === runId && row.scenarioId === code
        && row.pid === Number(filename[1]) && row.seq === index + 1
        && typeof row.turnId === 'string' && /^[a-z0-9_-]{1,128}$/iu.test(row.turnId)
        && Number.isSafeInteger(row.atMs) && row.atMs > 0
      const shape = row && (row.type === 'wake'
        ? row.role === 'coordinator' && Array.isArray(row.markers)
          && row.markers.every(value => typeof value === 'string' && /^QA_T404_RESULT_[1-5]$/u.test(value))
        : ['ready', 'completed'].includes(row.type)
          && (row.role === 'coordinator' || (row.role === 'worker' && slots.includes(row.slot))))
      if (!identity || !shape) throw new Error('T404: chitanța nu respectă contractul scenariului și al rulării.')
      const { schema, runId: owner, scenarioId, pid, seq, turnId, atMs } = row
      const identityFields = { schema, runId: owner, scenarioId, pid, seq, turnId, atMs }
      if (row.type === 'wake') {
        events.push({ ...identityFields, type: row.type, role: row.role, markers: row.markers })
      } else if (row.role === 'worker') {
        events.push({ ...identityFields, type: row.type, role: row.role, slot: row.slot })
      } else {
        events.push({ ...identityFields, type: row.type, role: row.role })
      }
    }
  }
  return events
}

async function release(directory: string, gate: Gate) {
  const file = await assertPlainPath(path.join(directory, gate))
  const before = Date.now()
  await fs.writeFile(file, '', { flag: 'wx' })
  return before
}

async function git(root: string, args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))) as NodeJS.ProcessEnv
  const { stdout } = await gitExec('git', ['--no-optional-locks', ...args], {
    cwd: root, windowsHide: true, timeout: 10_000, env: {
      ...env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    },
  })
  return stdout.trim()
}

async function prepareCheckouts(app: InstalledApp, root: string) {
  const project = await fs.realpath(await ownedPath(app, root))
  const metadata = await assertPlainPath(path.join(project, '.git'))
  const existing = await fs.lstat(metadata).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!existing) {
    await git(project, ['init', '--quiet', '--initial-branch=qa-t404', '--template='])
  } else if (!existing.isDirectory()) {
    throw new Error('T404: proiectul de probă trebuie să dețină propriul director Git.')
  }
  expect(await fs.realpath(await git(project, ['rev-parse', '--show-toplevel']))).toBe(project)
  const hasHead = await git(project, ['rev-list', '--all', '-1'])
  if (!hasHead) {
    await git(project, ['-c', 'core.hooksPath=' + path.join(project, '.git', 't404-no-hooks'),
      '-c', 'commit.gpgSign=false', '-c', 'user.name=Playlist QA', '-c', 'user.email=playlist@example.invalid',
      'commit', '--quiet', '--allow-empty', '-m', 'T404 fixture root'])
  }
  const commit = await git(project, ['rev-parse', '--verify', 'HEAD'])
  expect(commit).toMatch(/^[a-f0-9]{40,64}$/u)
  return { project, commit }
}

async function workerCheckout(app: InstalledApp, project: string, commit: string, input: unknown) {
  const requested = (input as { workspaceRoot?: unknown } | undefined)?.workspaceRoot
  if (typeof requested !== 'string') throw new Error('T404: tura workerului nu atestă directorul de execuție.')
  const checkout = await fs.realpath(await ownedPath(app, requested))
  expect(path.dirname(checkout)).toBe(path.join(project, '.creator-worktrees'))
  const metadata = await assertPlainPath(path.join(checkout, '.git'))
  expect((await fs.lstat(metadata)).isFile()).toBe(true)
  expect(await fs.realpath(await git(checkout, ['rev-parse', '--show-toplevel']))).toBe(checkout)
  expect(await git(checkout, ['rev-parse', '--verify', 'HEAD'])).toBe(commit)
  return checkout
}

function requireSingleRun<T extends { runId: string }>(runs: T[]) {
  expect(runs).toHaveLength(1)
  return runs[0]!.runId
}

test('T404 @P2 — Cinci rezultate simultane ajung exact o dată într-o singură trezire', async ({ app }, info) => {
  test.setTimeout(240_000)
  await journey(info, 'Cinci agenți eliberați împreună se termină cât coordonatorul lucrează. După eliberarea lui, o singură trezire primește toate rezultatele.', async () => {
    const run = runEnvironment()
    expect(app.missionScenario).toBe(code)
    expect(path.resolve(app.profileRoot)).toBe(path.resolve(run.profileRoot))
    const directory = await assertPlainPath(missionScenarioDirectory(run, code))
    const witness = () => readWitness(directory, run.runId)

    const name = await createProjectThroughUI(app, code)
    const location = new URL(app.page.url())
    const id = location.searchParams.get('workspaceId') ?? ''
    const conversationId = location.searchParams.get('conversationId') ?? ''
    expect(id).not.toBe('')
    expect(conversationId).not.toBe('')
    const projects = (await api(app, '/api/codevalanche/workspaces')).workspaces as { id: string; name: string; rootDir: string }[]
    const matches = projects.filter(project => project.id === id && project.name === name)
    expect(matches).toHaveLength(1)
    const workspace = { id, conversationId, rootDir: matches[0]!.rootDir }
    const { project, commit } = await prepareCheckouts(app, workspace.rootDir)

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

    const route = '/api/codevalanche/workspaces/' + encodeURIComponent(id) + '/projects'
    const state = async () => (await api(app, route)).state
    const overview = async () => {
      const { view } = await api(app, route + '?view=overview') as { view: ProjectsOverviewView }
      expect(view.coordinatorConversationId).toBe(conversationId)
      return view
    }
    const coordinatorRuns = async () => (await history(app, workspace)).map(row => row.runId).sort()
    const status = async (runId: string) => (await readRun(app, runId)).state?.status
    const setupRun = await send(app, workspace, 'QA_T404_CONFIGURE')
    await expect.poll(() => status(setupRun), polling).toBe('finished')
    await expect.poll(async () => (await state()).project?.settings?.revision, polling).toEqual(expect.any(Number))
    const details = await api(app, route)
    expect(details.presentation.settings.capabilities.worktreesSupported).toBe(true)
    const settings = details.state.project.settings
    const configuredProject = await api(app, route, 'POST', {
      action: 'settings', expectedSettingsRevision: settings.revision, patch: { useWorktrees: true },
    })
    expect(configuredProject.state.project.settings).toMatchObject({ useWorktrees: true })

    const occupiedRun = await send(app, workspace, 'QA_DELEGATE_T404')
    const beforeWake = [setupRun, occupiedRun].sort()
    expect(setupRun).not.toBe(occupiedRun)
    await expect.poll(async () => {
      const events = await witness()
      expect(events.filter(row => row.type !== 'ready')).toEqual([])
      return events.filter(row => row.type === 'ready').map(row => row.role === 'worker' ? row.slot : 0).sort()
    }, { ...polling, message: 'CLI-ul trebuie să ateste bariera pentru coordonator și pentru fiecare worker.' })
      .toEqual([0, ...slots])
    const readiness = await witness()
    expect(new Set(readiness.map(row => row.turnId)).size).toBe(6)
    const coordinatorReady = readiness.find(row => row.type === 'ready' && row.role === 'coordinator')!

    await expect.poll(async () => {
      const tasks = (await overview()).tasks ?? []
      return tasks.filter(task => task.nativeWorking).map(task => task.title).sort()
    }, polling).toEqual(slots.map(title))
    const tasks = (await overview()).tasks ?? []
    expect(tasks).toHaveLength(slots.length)
    const workers = await Promise.all(slots.map(async slot => {
      const task = tasks.find(row => row.title === title(slot))
      if (!task?.assignmentId || !task.conversationId) throw new Error('T404: lipsește identitatea workerului ' + slot + '.')
      const scope = { ...workspace, conversationId: task.conversationId }
      const runId = requireSingleRun(await history(app, scope))
      const native = await readRun(app, runId)
      expect(native.state?.status).toBe('running')
      const calls = externalCalls(native)
      expect(calls).toHaveLength(1)
      const checkout = await workerCheckout(app, project, commit, calls[0]!.input)
      return { slot, scope, title: task.title, assignmentId: task.assignmentId, runId, checkout }
    }))
    expect(new Set([conversationId, ...workers.map(worker => worker.scope.conversationId)]).size).toBe(6)
    expect(new Set(workers.map(worker => worker.assignmentId)).size).toBe(5)
    expect(new Set(workers.map(worker => worker.checkout.toLowerCase())).size).toBe(5)
    expect(new Set([...beforeWake, ...workers.map(worker => worker.runId)]).size).toBe(7)
    expect(await status(occupiedRun)).toBe('running')
    expect(await coordinatorRuns()).toEqual(beforeWake)
    expect(await readCoordinatorMissionRows(app, workspace)).toEqual([])
    const workerReleaseAt = await release(directory, 'release-workers')

    await expect.poll(async () => {
      const events = await witness()
      expect(events.filter(row => row.role === 'coordinator' && row.type !== 'ready')).toEqual([])
      return events.flatMap(row => row.type === 'completed' && row.role === 'worker' ? [row.slot] : []).sort()
    }, polling).toEqual(slots)
    const completed = (await witness()).filter(row => row.type === 'completed' && row.role === 'worker')
    for (const row of completed) {
      if (row.role !== 'worker') throw new Error('T404: finalizarea nu aparține unui worker.')
      const ready = readiness.find(item => item.type === 'ready' && item.role === 'worker' && item.slot === row.slot)
      expect(row).toMatchObject({ pid: ready?.pid, turnId: ready?.turnId })
      expect(row.atMs).toBeGreaterThanOrEqual(workerReleaseAt)
    }
    const completionTimes = completed.map(row => row.atMs)
    const spreadMs = Math.max(...completionTimes) - Math.min(...completionTimes)
    expect(spreadMs, 'Cele cinci finalizări CLI trebuie să încapă în aceeași fereastră de o secundă.').toBeLessThan(1_000)

    await expect.poll(async () => {
      const rows = (await overview()).tasks ?? []
      return rows.filter(row => row.state === 'done_not_verified').map(row => row.assignmentId).sort()
    }, polling).toEqual(workers.map(worker => worker.assignmentId).sort())
    for (const worker of workers) {
      expect((await history(app, worker.scope)).map(row => row.runId)).toEqual([worker.runId])
      const native = await readRun(app, worker.runId)
      expect(native.state?.workspace).toMatchObject({ id, conversationId: worker.scope.conversationId })
      expect(native.state?.status).toBe('finished')
      const calls = externalCalls(native)
      expect(calls.map(call => call.status)).toEqual(['resolved'])
      expect(calls[0]!.output).toMatchObject({ assistantMessage: marker(worker.slot) })
    }

    const expectedBodies = workers.map(worker =>
      'From ' + worker.title + ' (' + worker.scope.conversationId + '), run ' + worker.runId + ':\n\n' + marker(worker.slot)).sort()
    const reportRows = () => readCoordinatorMissionRows(app, workspace)
    await expect.poll(async () => (await reportRows()).map(row => row.body).sort(), polling).toEqual(expectedBodies)
    const rowsBeforeWake = await reportRows()
    expect(new Set(rowsBeforeWake.map(row => row.id)).size).toBe(slots.length)
    expect(await status(occupiedRun)).toBe('running')
    expect(await coordinatorRuns()).toEqual(beforeWake)
    expect((await witness()).filter(row => row.role === 'coordinator' && row.type !== 'ready')).toEqual([])
    const coordinatorReleaseAt = await release(directory, 'release-coordinator')
    expect(Math.max(...completionTimes)).toBeLessThanOrEqual(coordinatorReleaseAt)

    const wakes = async () => (await witness()).filter(row => row.type === 'wake')
    await expect.poll(async () => (await wakes()).length, polling).toBe(1)
    const [wake] = await wakes()
    if (wake?.type !== 'wake') throw new Error('T404: lipsește chitanța de intrare a trezirii.')
    expect([...wake.markers].sort(), 'CLI-ul trebuie să primească exact cele cinci rezultate în același prompt de wake.')
      .toEqual(expectedMarkers)
    const coordinatorCompletions = (await witness()).filter(row => row.type === 'completed' && row.role === 'coordinator')
    expect(coordinatorCompletions).toHaveLength(1)
    const [coordinatorEnd] = coordinatorCompletions
    expect(coordinatorEnd).toMatchObject({ pid: coordinatorReady.pid, turnId: coordinatorReady.turnId })
    expect(coordinatorEnd!.atMs).toBeGreaterThanOrEqual(coordinatorReleaseAt)
    expect(wake.atMs).toBeGreaterThanOrEqual(coordinatorEnd!.atMs)
    expect(wake.turnId).not.toBe(coordinatorReady.turnId)

    const freshRuns = async () => (await coordinatorRuns()).filter(runId => !beforeWake.includes(runId))
    await expect.poll(async () => (await freshRuns()).length, polling).toBe(1)
    const [wakeRun] = await freshRuns()
    await expect.poll(() => status(wakeRun!), polling).toBe('finished')
    expect(await status(occupiedRun)).toBe('finished')
    const nativeWake = await readRun(app, wakeRun!)
    expect(nativeWake.state?.workspace).toMatchObject({ id, conversationId })
    const wakeCalls = externalCalls(nativeWake)
    expect(wakeCalls.map(call => call.status)).toEqual(['resolved'])
    const prompt = (wakeCalls[0]!.input as { prompt?: unknown } | undefined)?.prompt
    if (typeof prompt !== 'string') throw new Error('T404: tura nativă nu atestă promptul trezirii.')
    expect(prompt).toContain('This message is from the app, not the owner.')
    expect((prompt.match(/\bQA_T404_RESULT_[1-5]\b/gu) ?? []).sort()).toEqual(expectedMarkers)

    // Keep checking the invariant across the engine's 30 s wake retry and two
    // 2 s polls. A duplicate fails immediately, even during the retry window.
    const expectedReceipts = [...readiness, ...completed, coordinatorEnd!, wake]
      .map(row => row.pid + ':' + row.seq).sort()
    const idleSince = performance.now()
    await expect.poll(async () => {
      expect(await coordinatorRuns()).toEqual([...beforeWake, wakeRun!].sort())
      expect((await witness()).map(row => row.pid + ':' + row.seq).sort()).toEqual(expectedReceipts)
      expect((await reportRows()).map(row => row.id).sort()).toEqual(rowsBeforeWake.map(row => row.id).sort())
      expect((await overview()).summary?.working).toBe(false)
      return performance.now() - idleSince >= 34_000
    }, { timeout: 42_000, intervals: [250, 500, 1_000] }).toBe(true)

    const file = await assertPlainPath(info.outputPath('mission-batched-wake.json'))
    await fs.writeFile(file, JSON.stringify({
      workerReleaseAt, coordinatorReleaseAt, spreadMs, setupRun, occupiedRun, wakeRun, checkoutCommit: commit,
      workers: workers.map(({ slot, assignmentId, runId, scope, checkout }) => ({
        slot, assignmentId, runId, conversationId: scope.conversationId, checkout: path.basename(checkout),
      })),
      ready: readiness, completed, coordinatorEnd, wake, coordinatorRowIds: rowsBeforeWake.map(row => row.id),
    }, null, 2) + '\n', { flag: 'wx' })
    await info.attach('Bariera comună, finalizările și promptul unic atestat de CLI', { path: file, contentType: 'application/json' })
    return 'Cei cinci agenți s-au terminat într-o fereastră sub o secundă, cu tura inițială încă activă. O singură trezire a primit toate cele cinci rezultate exact o dată.'
  })
})
