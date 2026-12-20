import fs from 'node:fs/promises'
import path from 'node:path'
import { test, expect } from '../fixtures/installed.ts'
import { readCoordinatorMissionRows } from '../lib/mission-journey.ts'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { assertPlainPath, runEnvironment } from '../lib/report-files.mjs'
import { api, createProjectThroughUI, history, journey, readRun, send } from '../lib/user-journeys.ts'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids.ts'
import { sanitizeCodevalancheModelPickerTestId } from '../../app/studio/_components/codevalancheStudioModelPickerGroups'
import type { ProjectsOverviewView } from '../../lib/projects/codevalancheProjectsView.ts'

const code = 'T409'
const workerLetters = ['A', 'B', 'C'] as const
const workerTitle = (letter: typeof workerLetters[number]) => 'QA T409 worker ' + letter
const instruction = (letter: typeof workerLetters[number]) => 'QA_T409_HOLD_' + letter + '. Stay active until the desktop closes.'
const answer = 'MISSION_FIXTURE_OK'
const restartMarker = '[codevalanche:missions.agentRestarted]'
const offeredModel = 'codex:playlist-missions'
const fixtureConnection = 'cvconn_00000401-0000-4000-8000-000000000401'

function completedFixtureTurnIds(result: Awaited<ReturnType<typeof readRun>>) {
  return (result.events ?? []).flatMap(event => {
    if (event.kind !== 'evidence.added') return []
    const payload = event.payload as { kind?: unknown; content?: unknown }
    if (payload.kind !== 'stream_json' || typeof payload.content !== 'string') return []
    let frame
    try { frame = JSON.parse(payload.content) } catch { return [] }
    return frame?.schema === 'codevalanche.harness_semantic_event.v1' && frame.raw?.type === 'turn/completed'
      && frame.raw.turn?.status === 'completed' && typeof frame.raw.turn.id === 'string' ? [frame.raw.turn.id as string] : []
  })
}

test('T409 @P2 — Trei agenți activi reiau fiecare o singură dată după redeschidere', async ({ app }, info) => {
  test.setTimeout(220_000)
  await journey(info, 'Închiderea din UI întrerupe trei agenți activi. La redeschidere, fiecare reia munca o singură dată și livrează un singur rezultat.', async () => {
    const run = runEnvironment()
    expect(app.missionScenario).toBe(code)
    const name = await createProjectThroughUI(app, code)
    const location = new URL(app.page.url())
    const id = location.searchParams.get('workspaceId')
    const conversationId = location.searchParams.get('conversationId')
    if (!id || !conversationId) throw new Error('Lipsește identitatea misiunii QA.')
    const projects = (await api(app, '/api/codevalanche/workspaces')).workspaces as { id: string; name: string; rootDir: string }[]
    const found = projects.filter(project => project.id === id && project.name === name)
    expect(found).toHaveLength(1)
    const workspace = { id, conversationId, rootDir: found[0]!.rootDir }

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
    const overview = async () => {
      const { view } = await api(app, route + '?view=overview')
      const typed = view as ProjectsOverviewView
      expect(typed.coordinatorConversationId).toBe(conversationId)
      return typed
    }
    const useWorktrees = async () => {
      const { revision } = (await api(app, route)).state.project.settings
      const updated = await api(app, route, 'POST', { action: 'settings', expectedSettingsRevision: revision, patch: { useWorktrees: true } })
      expect(updated.state.project.settings).toMatchObject({ useWorktrees: true, localAccess: true, revision: revision + 1 })
      expect(updated.state.project.settings).not.toHaveProperty('maxParallel')
    }
    const silentTurns = async () => (await readMissionJournal(run, code)).filter(row => row.type === 'turn' && row.mode === 'silent')
    const report = () => readCoordinatorMissionRows(app, workspace)

    // Initialize the coordinator before it delegates the three workers.
    const initialCoordinatorRun = await send(app, workspace, 'Initialize the T409 recovery exercise.')
    await expect.poll(async () => (await readRun(app, initialCoordinatorRun)).state?.status, { timeout: 30_000 }).toBe('finished')
    const project = await api(app, route)
    expect(project.presentation.settings.capabilities.worktreesSupported, 'T409 requires a QA project with a Git HEAD.').toBe(true)
    await useWorktrees()
    const delegation = await send(app, workspace, 'Run QA_DELEGATE_T409 with all three declared workers.')
    await expect.poll(async () => (await readRun(app, delegation)).state?.status, { timeout: 30_000 }).toBe('finished')

    // Fără limită de agenți (regula nativă): toți trei pornesc odată, niciunul nu stă la coadă.
    await expect.poll(async () => {
      const tasks = (await overview()).tasks ?? []
      return { working: tasks.filter(task => task.state === 'working').length,
        queued: tasks.filter(task => task.state === 'queued').length, fixtureTurns: (await silentTurns()).length }
    }, { timeout: 30_000 }).toEqual({ working: 3, queued: 0, fixtureTurns: 3 })

    const before = new Map<string, { title: string; conversationId: string; runId: string; startedAtMs: number; checkout: string }>()
    const tasks = (await overview()).tasks!
    expect(tasks.map(task => task.title).sort()).toEqual(workerLetters.map(workerTitle))
    for (const task of tasks) {
      expect(task.state).toBe('working')
      const runs = await history(app, { ...workspace, conversationId: task.conversationId })
      expect(runs).toHaveLength(1)
      const initial = await readRun(app, runs[0]!.runId)
      expect(initial.state?.workspace).toMatchObject({ id, conversationId: task.conversationId })
      expect(initial.state?.status).toBe('running')
      const letter = workerLetters.find(value => workerTitle(value) === task.title)
      if (!letter) throw new Error('A apărut un agent din afara fixture-ului.')
      const calls = initial.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
      expect(calls.map(call => call.status)).toEqual(['running'])
      expect(calls[0]!.input).toMatchObject({ displayPrompt: instruction(letter) })
      const checkout = (calls[0]!.input as { workspaceRoot?: unknown }).workspaceRoot
      if (typeof checkout !== 'string') throw new Error('Lipsește checkout-ul agentului.')
      const relativeCheckout = path.relative(workspace.rootDir, checkout).split(path.sep)
      expect(relativeCheckout).toEqual(['.creator-worktrees', expect.stringMatching(/^[A-Za-z0-9._-]+$/u)])
      expect(relativeCheckout[1]).not.toBe('..')
      const started = initial.events?.find(event => event.kind === 'run.started')
      expect(started).toBeDefined()
      before.set(task.assignmentId, { title: task.title, conversationId: task.conversationId, runId: runs[0]!.runId,
        startedAtMs: Date.parse(started!.ts), checkout })
    }
    expect(before.size).toBe(3)
    const initialWorkers = [...before.values()]
    // Cele trei ture pornesc odată, deci jurnalul nu le leagă de un agent anume: fiecare tură are PID-ul ei
    // și vine după pornirea primei rulări.
    const initialTurns = await silentTurns()
    for (const turn of initialTurns) {
      if (!turn.turnId) throw new Error('Jurnalul fixture-ului nu confirmă ID-ul turei.')
      expect(turn.turnId).toBe('mission-fixture-turn-' + turn.pid + '-1')
      expect(turn.atMs).toBeGreaterThanOrEqual(Math.min(...initialWorkers.map(worker => worker.startedAtMs)))
    }
    const initialPids = initialTurns.map(turn => turn.pid)
    expect(new Set(initialWorkers.map(worker => worker.conversationId)).size).toBe(3)
    expect(new Set(initialWorkers.map(worker => worker.runId)).size).toBe(3)
    expect(new Set(initialPids).size).toBe(3)
    expect(new Set(initialWorkers.map(worker => worker.checkout.toLowerCase())).size).toBe(3)
    const beforePulse = await app.pulse()
    expect(beforePulse).toMatchObject({ testMode: true, pid: app.pid, runId: run.runId, profile: app.profileName, missionScenario: code })
    const beforeRoot = app.profileRoot
    expect(await report()).toEqual([])
    const activeStates = await Promise.all(initialWorkers.map(worker => readRun(app, worker.runId)))
    expect(activeStates.map(result => result.state?.status)).toEqual(['running', 'running', 'running'])

    await info.attach('Cei trei agenți activi înainte de Close', {
      body: Buffer.from(JSON.stringify({ desktopPid: beforePulse.pid, profile: beforePulse.profile,
        workers: [...before].map(([assignmentId, worker]) => ({ assignmentId, ...worker })),
        turns: initialTurns.map(({ pid, turnId, atMs }) => ({ pid, turnId, atMs })) }, null, 2)),
      contentType: 'application/json',
    })

    const close = app.page.getByTestId(ids.windowButton('close')).filter({ visible: true })
    await expect(close).toHaveCount(1)
    await close.click({ noWaitAfter: true })
    await app.waitForClose(30_000)
    expect(app.isRunning()).toBe(false)
    await app.restart()
    const afterPulse = await app.pulse()
    expect(afterPulse).toMatchObject({ testMode: true, pid: app.pid, runId: beforePulse.runId,
      profile: beforePulse.profile, missionScenario: code, missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1' })
    expect(afterPulse.pid).not.toBe(beforePulse.pid)
    expect(app.profileRoot).toBe(beforeRoot)

    await expect.poll(async () => ((await overview()).tasks ?? []).map(task => task.state).sort(), { timeout: 60_000 })
      .toEqual(['done_not_verified', 'done_not_verified', 'done_not_verified'])
    const finalTasks = (await overview()).tasks!
    expect(finalTasks.map(task => task.assignmentId).sort()).toEqual([...before.keys()].sort())
    const rows = await report()
    expect(rows).toHaveLength(6)
    expect(new Set(rows.map(row => row.id)).size).toBe(6)
    const journal = await readMissionJournal(run, code)
    expect(journal.filter(row => row.type === 'turn' && row.mode === 'silent')).toHaveLength(3)
    expect(journal.filter(row => row.type === 'steer' && row.watchdogNudge)).toEqual([])
    const recoveredPids = new Set<number>()
    const recoveredRunIds = new Set<string>()

    for (const [assignmentId, worker] of before) {
      const final = finalTasks.find(task => task.assignmentId === assignmentId)
      expect(final).toMatchObject({ title: worker.title, conversationId: worker.conversationId,
        state: 'done_not_verified', nativeWorking: false, nativeError: null })
      const runs = await history(app, { ...workspace, conversationId: worker.conversationId })
      expect(runs).toHaveLength(2)
      expect(runs.filter(row => row.runId === worker.runId)).toHaveLength(1)
      const old = await readRun(app, worker.runId)
      expect(old.state?.status).toBe('interrupted')
      const replacements = runs.filter(row => row.runId !== worker.runId)
      expect(replacements).toHaveLength(1)
      const recoveredRunId = replacements[0]!.runId
      recoveredRunIds.add(recoveredRunId)
      const recovered = await readRun(app, recoveredRunId)
      expect(recovered.state?.workspace).toMatchObject({ id, conversationId: worker.conversationId })
      expect(recovered.state?.status).toBe('finished')
      const calls = recovered.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
      expect(calls.map(call => call.status)).toEqual(['resolved'])
      expect(calls[0]!.input).toMatchObject({ workspaceRoot: worker.checkout, displayPrompt:
        'You were restarted by the app after a long silence or an interruption. Continue the task; your earlier messages are above.' })
      expect(calls[0]!.output).toMatchObject({ assistantMessage: answer })

      const completedTurns = completedFixtureTurnIds(recovered)
      expect(completedTurns).toHaveLength(1)
      const resumedTurns = journal.filter(row => row.type === 'turn' && row.turnId === completedTurns[0])
      expect(resumedTurns).toHaveLength(1)
      const resumed = resumedTurns[0]!
      expect(resumed.mode).toBe('normal')
      expect(resumed.atMs).toBeGreaterThanOrEqual(app.startedAt)
      expect(initialPids).not.toContain(resumed.pid)
      recoveredPids.add(resumed.pid)

      const header = 'From ' + worker.title + ' (' + worker.conversationId + '), run '
      const workerRows = rows.filter(row => row.body.startsWith(header))
      expect(workerRows.map(row => row.body)).toEqual([
        header + worker.runId + ':\n\n' + restartMarker,
        header + recoveredRunId + ':\n\n' + answer,
      ])
      const file = await assertPlainPath(info.outputPath('mission-recovery-' + worker.title.slice(-1) + '.json'))
      await fs.writeFile(file, JSON.stringify({ assignmentId, conversationId: worker.conversationId,
        desktop: { beforePid: beforePulse.pid, afterPid: afterPulse.pid, profile: afterPulse.profile },
        before: { runId: worker.runId, startedAtMs: worker.startedAtMs, status: old.state?.status, pidsOfTheThreeTurns: initialPids },
        after: { pid: resumed.pid, runId: recoveredRunId, turnId: resumed.turnId, atMs: resumed.atMs, status: recovered.state?.status },
        result: { messageId: workerRows[1]!.id, text: answer }, restartMessageId: workerRows[0]!.id }, null, 2) + '\n', { flag: 'wx' })
      await info.attach('Recuperare ' + worker.title, { path: file, contentType: 'application/json' })
    }
    expect(recoveredPids.size).toBe(3)
    expect(recoveredRunIds.size).toBe(3)
    expect(await report()).toEqual(rows)
    return 'Trei PID-uri erau active înainte de Close. După redeschiderea aceluiași profil, fiecare agent are o singură rulare nouă și un singur rezultat în coordonator.'
  })
})
