import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { promisify } from 'node:util'
import path from 'node:path'
import { expect, test } from '../../fixtures/installed.ts'
import { realHarness, realT409Ready } from './serial-fixture.ts'
import { readCoordinatorMissionRows } from '../../lib/mission-journey.ts'
import { assertPlainPath } from '../../lib/report-files.mjs'
import { pickPlaylistNativeModel } from '../../lib/models-response.ts'
import { api, approveOnce, createProjectThroughUI, finish, health, history, ids, journey, modelsInventory, ownedPath,
  readRun, selectHarness, selectPermission, send } from '../../lib/user-journeys.ts'
import type { ProjectsOverviewView } from '../../../lib/projects/codevalancheProjectsView.ts'

const runGit = promisify(execFile)
const slots = ['A', 'B', 'C'] as const
type Slot = typeof slots[number]
const title = (slot: Slot) => `QA T409 real worker ${slot}`
const answer = (slot: Slot) => `QA_T409_${slot}_DONE`
const file = (slot: Slot) => `qa-t409-result-${slot}.txt`
const resultBytes = (slot: Slot) => Buffer.from(`QA_T409_RESULT_${slot}\n`, 'utf8')
const restartPrompt = 'You were restarted by the app after a long silence or an interruption. Continue the task; your earlier messages are above.'
const restartMarker = '[codevalanche:missions.agentRestarted]'

test.skip(!realT409Ready(), 'NERULAT. T409 real cere launcher serial QA dedicat și CLI oficial deja conectat.')

test('T409 real — Close recuperează trei workeri și publică un singur rezultat per worker', async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, 'Trei workeri reali ating bariera înainte de Close. După redeschidere, aceiași workeri reiau execuția și publică exact un rezultat fiecare.', async () => {
    const harness = realHarness()!
    const beforePulse = await health(app)
    expect(beforePulse).toMatchObject({ pid: app.pid, runId: app.runId, profile: 'creator-desktop-test',
      rustActive: true, nodeRunning: false, missionScenario: null, chaosScenario: null, missionCliIdentity: null })
    expect(beforePulse[harness === 'codex' ? 'codexFound' : 'claudeFound']).toBe(true)
    const connections = (await modelsInventory(app)).entries.filter(row => row.harnessId === harness
      && row.kind === 'native_account' && row.method === 'official_login')
    expect(connections).toHaveLength(1)
    const selected = pickPlaylistNativeModel(connections[0]!, harness)
    const modelId = selected.choice?.modelId ?? selected.modelId.split(':').at(-1)
    expect(modelId).toBeTruthy()
    const choice = { harnessId: harness, driverId: connections[0]!.driverId, modelId }
    let resolvedConnection: string | undefined
    const scopeRun = (run: Awaited<ReturnType<typeof readRun>>, conversationId: string) => {
      expect(run.state?.workspace).toMatchObject({ id: workspace.id, conversationId })
      const effective = run.state?.engine?.modelChoice
      expect(effective).toMatchObject(choice)
      // Run admission binds the catalog choice to its effective connection ID.
      expect(effective?.connectionId).toBeTruthy()
      resolvedConnection ??= effective!.connectionId
      expect(effective!.connectionId).toBe(resolvedConnection)
      const calls = run.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
      expect(calls).toHaveLength(1)
      return calls[0]!
    }

    const name = await createProjectThroughUI(app, 'T409-real')
    const route = new URL(app.page.url()).searchParams
    const id = route.get('workspaceId'), conversationId = route.get('conversationId')
    if (!id || !conversationId) throw new Error('Lipsește identitatea misiunii reale QA.')
    const registered = (await api(app, '/api/codevalanche/workspaces')).workspaces as { id: string; name: string; rootDir: string }[]
    const matches = registered.filter(row => row.id === id && row.name === name)
    expect(matches).toHaveLength(1)
    const workspace = { id, conversationId, rootDir: matches[0]!.rootDir }
    const root = await fs.realpath(await ownedPath(app, workspace.rootDir))
    const physical = async (relative: string) => assertPlainPath(await ownedPath(app, path.join(root, relative)))
    const workspaceRoute = `/api/codevalanche/workspaces/${encodeURIComponent(id)}`
    const projectRoute = `${workspaceRoute}/projects`
    const overview = async () => {
      const view = (await api(app, `${projectRoute}?view=overview`)).view as ProjectsOverviewView
      expect(view.coordinatorConversationId).toBe(conversationId)
      return view
    }
    const put = async (relative: string, content: string) => {
      await physical(relative)
      await api(app, `${workspaceRoute}/files`, 'PUT', { path: relative, content, expectedPreviousContentSha256: 'absent' })
    }
    const absent = async (relative: string) => {
      await expect(fs.lstat(await physical(relative))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    const inCheckout = (checkout: string, relative: string) => physical(path.relative(root, path.join(checkout, relative)))
    const ready = async (checkout: string, slot: Slot, generation: number) => {
      const location = await inCheckout(checkout, `qa-t409-ready-${generation}-${slot}.json`)
      try {
        const row = JSON.parse(await fs.readFile(location, 'utf8'))
        expect(row).toMatchObject({ schema: 1, slot, generation, runKey: app.runId })
        expect(Number.isSafeInteger(row.shellPid) && row.shellPid > 0).toBe(true)
        return row.shellPid as number
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null
        throw error
      }
    }
    const openCoordinator = async () => {
      const href = new URL(`/studio?${new URLSearchParams({ workspaceId: id, conversationId })}`, app.page.url())
      await app.page.goto(href.href)
      await expect(app.page.getByTestId(ids.composer)).toBeVisible({ timeout: 30_000 })
      expect(new URL(app.page.url()).searchParams.get('conversationId')).toBe(conversationId)
    }

    await put('qa-t409-owner.txt', `${app.runId}\n`)
    await put('qa-t409-barrier.ps1', await fs.readFile(new URL('./qa-t409-barrier.ps1', import.meta.url), 'utf8'))
    const assets = ['qa-t409-owner.txt', 'qa-t409-barrier.ps1']
    const git = (...args: string[]) => runGit('git', [
      '-C', root, '-c', 'core.hooksPath=.git/playlist-no-hooks', '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Playlist QA', '-c', 'user.email=playlist.invalid', ...args,
    ], { windowsHide: true, timeout: 15_000 })
    expect(await fs.realpath((await git('rev-parse', '--show-toplevel')).stdout.trim())).toBe(root)
    const pendingAssets = await git('status', '--porcelain', '--', ...assets)
    if (pendingAssets.stdout.trim()) {
      await git('add', '--', ...assets)
      await git('commit', '--only', '-m', 'Prepare the owned T409 barrier', '--', ...assets)
    }
    const headAssets = await git('ls-tree', '--name-only', 'HEAD', '--', ...assets)
    expect(headAssets.stdout.trim().split(/\r?\n/u).sort()).toEqual([...assets].sort())
    await selectHarness(app, harness)
    await selectPermission(app, harness, 'ask')
    const initial = await send(app, workspace, 'Reply exactly QA_T409_READY and end the turn. Do not start any workers or use tools.')
    const initialCall = scopeRun(await finish(app, initial, harness), conversationId)
    expect(initialCall.output).toMatchObject({ assistantMessage: 'QA_T409_READY' })
    expect((await overview()).tasks).toEqual([])

    const { project } = (await api(app, projectRoute)).state
    const configured = await api(app, projectRoute, 'POST', { action: 'settings', expectedSettingsRevision: project.settings.revision,
      patch: { useWorktrees: true, localAccess: true, preapprovedFolderPaths: [] } })
    expect(configured.state.project.settings).toMatchObject({ useWorktrees: true, localAccess: true, preapprovedFolderPaths: [] })
    const revision = configured.state.project.autonomy?.revision ?? 0
    const autonomy = await api(app, projectRoute, 'POST', { action: 'autonomy', expectedAutonomyRevision: revision, mode: 'automatic' })
    expect(autonomy.state.project.autonomy).toEqual({ revision: revision + 1, mode: 'automatic' })

    const instructions = slots.map(slot => ({ title: title(slot), instructions: [
      `Run this exact command from the current QA project once: powershell.exe -NoProfile -NonInteractive -File .\\qa-t409-barrier.ps1 -Slot ${slot} -RunKey ${app.runId}`,
      'The command is a bounded QA barrier. Run it in the foreground with a 180000 ms tool timeout when supported. Wait for it without retrying. If the app restarts your turn, run the exact same command once again.',
      `After the command succeeds and prints ${answer(slot)}, reply with exactly ${answer(slot)} and finish.`,
      'Do not create the result yourself, start another process, change the gate, use the network, or touch files outside this project.',
    ].join(' ') }))
    const delegation = await send(app, workspace, [
      `Call missions_start_agents exactly once with these three agents: ${JSON.stringify({ agents: instructions })}.`,
      'Return immediately with QA_T409_DELEGATED. Do not wait for the workers, execute commands, or change files.',
      'When the app later reports an agent result or restart, summarize it briefly without starting more agents, sending follow-ups or changing files.',
    ].join('\n'))
    if (harness === 'claude-code') {
      await expect.poll(async () => {
        const state = (await readRun(app, delegation)).state
        return Boolean(state?.pendingApprovalIds.length) || ['finished', 'failed', 'cancelled', 'interrupted'].includes(state?.status ?? '')
      }, { timeout: 60_000 }).toBe(true)
      const pending = await readRun(app, delegation)
      if (pending.state?.pendingApprovalIds.length) {
        expect(pending.state.workspace).toMatchObject({ id, conversationId })
        expect(pending.state.pendingApprovalIds).toHaveLength(1)
        const approvalId = pending.state.pendingApprovalIds[0]
        const requests = (pending.events ?? []).filter(event => event.kind === 'approval.requested' && (event.payload as { approvalId?: unknown }).approvalId === approvalId)
        expect(requests).toHaveLength(1)
        const request = requests[0]!.payload as { scope: string; nativeRequest: { method: string; harnessId: string; cwd: string } }
        expect(request).toMatchObject({ scope: 'remote.execute', nativeRequest: {
          harnessId: 'claude-code', method: 'mcp__codevalanche_permission__missions_start_agents',
        } })
        expect(await fs.realpath(request.nativeRequest.cwd)).toBe(root)
        await expect(app.page.getByTestId(ids.approvalCard)).toHaveCount(1)
        await approveOnce(app, delegation)
      }
    }
    scopeRun(await finish(app, delegation, harness), conversationId)

    await expect.poll(async () => (await overview()).tasks?.map(task => [task.title, task.nativeWorking]).sort(), { timeout: 60_000 })
      .toEqual(slots.map(slot => [title(slot), true]))
    const firstTasks = (await overview()).tasks!
    const workers = await Promise.all(slots.map(async slot => {
      const task = firstTasks.find(row => row.title === title(slot))!
      const workerScope = { ...workspace, conversationId: task.conversationId }
      expect(task.conversationId).not.toBe(conversationId)
      const runs = await history(app, workerScope)
      expect(runs).toHaveLength(1)
      const firstRun = runs[0]!.runId
      expect(firstRun).toMatch(/^run_missions_/u)
      const run = await readRun(app, firstRun)
      expect(run.state?.status).toBe('running')
      const call = scopeRun(run, task.conversationId)
      expect(call.input).toMatchObject({ displayPrompt: instructions.find(row => row.title === task.title)!.instructions,
        nativePermission: { value: harness === 'codex' ? ':workspace' : 'auto' } })
      const checkout = (call.input as { workspaceRoot?: string }).workspaceRoot
      if (!checkout) throw new Error('Lipsește checkout-ul workerului real.')
      expect(path.relative(root, checkout).split(path.sep))
        .toEqual(['.creator-worktrees', expect.stringMatching(/^[A-Za-z0-9._-]+$/u)])
      await expect(fs.lstat(await inCheckout(checkout, file(slot)))).rejects.toMatchObject({ code: 'ENOENT' })
      return { slot, checkout, assignmentId: task.assignmentId, conversationId: task.conversationId, firstRun }
    }))
    expect(new Set(workers.map(row => row.conversationId)).size).toBe(3)
    expect(new Set(workers.map(row => row.firstRun)).size).toBe(3)
    expect(new Set(workers.map(row => row.checkout.toLowerCase())).size).toBe(3)
    const firstReady = () => Promise.all(workers.map(worker => ready(worker.checkout, worker.slot, 1)))
    try {
      await expect.poll(firstReady, { timeout: 60_000 }).toEqual(slots.map(() => expect.any(Number)))
    } catch (error) {
      const states = await Promise.all(workers.map(async worker => {
        const observed = await readRun(app, worker.firstRun)
        return { slot: worker.slot, status: observed.state?.status, approvalCount: observed.state?.pendingApprovalIds.length,
          errors: observed.events?.filter(event => event.kind === 'tool.failed')
            .map(event => ((event.payload as { error?: unknown }).error as { code?: string } | undefined)?.code) }
      }))
      await info.attach('Starea workerilor înainte de barieră', { contentType: 'application/json', body: JSON.stringify(states) })
      throw error
    }
    expect(new Set(await firstReady()).size).toBe(3)
    await absent('qa-t409-phase-2.txt')
    await absent('qa-t409-release-2.txt')
    expect(await readCoordinatorMissionRows(app, workspace)).toEqual([])
    await info.attach('T409 real înainte de Close', { contentType: 'application/json', body: JSON.stringify({
      harness, desktopPid: beforePulse.pid, workspaceId: id, coordinatorId: conversationId, workers,
    }) })

    const close = app.page.getByTestId(ids.windowButton('close')).filter({ visible: true })
    await expect(close).toHaveCount(1)
    await close.click({ noWaitAfter: true })
    await app.waitForClose(30_000)
    expect(app.isRunning()).toBe(false)
    // Flip the generation only after the original desktop exited. Generation
    // one workers can retire but can never observe a writable result gate.
    await fs.writeFile(await physical('qa-t409-phase-2.txt'), `${app.runId}\n`, { flag: 'wx' })
    await app.restart()
    const afterPulse = await health(app)
    expect(afterPulse).toMatchObject({ pid: app.pid, runId: beforePulse.runId, profile: beforePulse.profile,
      missionScenario: null, chaosScenario: null, missionCliIdentity: null })
    expect(afterPulse.pid).not.toBe(beforePulse.pid)
    await openCoordinator()

    await expect.poll(async () => Promise.all(workers.map(worker => ready(worker.checkout, worker.slot, 2))), { timeout: 75_000 })
      .toEqual(slots.map(() => expect.any(Number)))
    expect((await overview()).tasks?.map(task => task.assignmentId).sort()).toEqual(workers.map(worker => worker.assignmentId).sort())
    const replacements = await Promise.all(workers.map(async worker => {
      const runs = await history(app, { ...workspace, conversationId: worker.conversationId })
      expect(runs).toHaveLength(2)
      const resumed = runs.find(row => row.runId !== worker.firstRun)!.runId
      expect(resumed).toMatch(/^run_missions_/u)
      expect((await readRun(app, worker.firstRun)).state?.status).toBe('interrupted')
      const run = await readRun(app, resumed)
      expect(run.state?.status).toBe('running')
      expect(scopeRun(run, worker.conversationId).input).toMatchObject({ displayPrompt: restartPrompt, workspaceRoot: worker.checkout })
      await expect(fs.lstat(await inCheckout(worker.checkout, file(worker.slot)))).rejects.toMatchObject({ code: 'ENOENT' })
      return { ...worker, resumed, resumedShellPid: await ready(worker.checkout, worker.slot, 2) }
    }))
    expect(new Set(replacements.map(row => row.resumed)).size).toBe(3)
    expect(new Set(replacements.map(row => row.resumedShellPid)).size).toBe(3)
    await put('qa-t409-release-2.txt', `${app.runId}\n`)

    await expect.poll(async () => (await overview()).tasks?.map(task => task.state).sort(), { timeout: 75_000 })
      .toEqual(slots.map(() => 'done_not_verified'))
    const report = () => readCoordinatorMissionRows(app, workspace)
    const reportedOutputs = new Map(await Promise.all(replacements.map(async worker => {
      const run = await readRun(app, worker.resumed)
      expect(run.state?.status).toBe('finished')
      const { assistantMessage } = scopeRun(run, worker.conversationId).output as { assistantMessage?: string }
      if (typeof assistantMessage !== 'string') throw new Error('Lipsește răspunsul nativ al workerului.')
      const marker = answer(worker.slot)
      expect(assistantMessage.trim().split(/\r?\n/u).at(-1)).toBe(marker)
      expect(assistantMessage.split(marker)).toHaveLength(2)
      return [worker.slot, assistantMessage] as const
    })))
    const expectedBodies = replacements.flatMap(worker => {
      const header = `From ${title(worker.slot)} (${worker.conversationId}), run `
      return [`${header}${worker.firstRun}:\n\n${restartMarker}`, `${header}${worker.resumed}:\n\n${reportedOutputs.get(worker.slot)}`]
    })
    await expect.poll(async () => (await report()).map(row => row.body).sort(), { timeout: 45_000 }).toEqual(expectedBodies.sort())
    const rows = await report()
    expect(new Set(rows.map(row => row.id)).size).toBe(6)
    for (const worker of replacements) {
      const run = await readRun(app, worker.resumed)
      expect(run.state?.status).toBe('finished')
      expect(run.events?.filter(event => event.kind === 'run.finished')).toHaveLength(1)
      expect(scopeRun(run, worker.conversationId).output).toMatchObject({ assistantMessage: reportedOutputs.get(worker.slot) })
      expect((await history(app, { ...workspace, conversationId: worker.conversationId })).map(row => row.runId).sort())
        .toEqual([worker.firstRun, worker.resumed].sort())
      const expected = resultBytes(worker.slot)
      expect(await fs.readFile(await inCheckout(worker.checkout, file(worker.slot)))).toEqual(expected)
      expect((await fs.readdir(worker.checkout)).filter(name => /^qa-t409-result-/u.test(name))).toEqual([file(worker.slot)])
      const resultHeader = `From ${title(worker.slot)} (${worker.conversationId}), run ${worker.resumed}:\n\n`
      const row = rows.find(entry => entry.body === resultHeader + reportedOutputs.get(worker.slot))!
      const rendered = app.page.getByTestId(ids.assistantMessage).and(app.page.locator(`[data-message-id=${JSON.stringify(row.id)}]`))
      await expect(rendered.getByTestId(ids.assistantBody)).toHaveText(reportedOutputs.get(worker.slot)!)
      await expect(rendered).not.toContainText(worker.resumed)
    }
    expect((await fs.readdir(root)).filter(name => /^qa-t409-result-/u.test(name))).toEqual([])
    let resultWakes: string[] = []
    await expect.poll(async () => {
      const runs = (await history(app, workspace)).filter(row => row.runId.startsWith('run_missions_'))
      const completed = (await Promise.all(runs.map(row => readRun(app, row.runId))))
        .filter(run => run.state?.status === 'finished')
      const observed = new Set<Slot>()
      resultWakes = []
      for (const run of completed) {
        const input = scopeRun(run, conversationId).input as { displayPrompt?: string }
        const prompt = input.displayPrompt ?? ''
        const covered = slots.filter(slot => prompt.includes(title(slot)) && prompt.includes(answer(slot)))
        if (covered.length) resultWakes.push(run.state!.runId!)
        for (const slot of covered) observed.add(slot)
      }
      return [...observed].sort()
    }, { timeout: 60_000 }).toEqual([...slots])
    await info.attach('T409 real după redeschidere', { contentType: 'application/json', body: JSON.stringify({
      harness, desktopPid: afterPulse.pid, workspaceId: id, coordinatorId: conversationId, replacements,
      results: slots.map(slot => ({ file: file(slot), sha256: createHash('sha256').update(resultBytes(slot)).digest('hex') })),
      reportIds: rows.map(row => row.id), coordinatorResultWakes: resultWakes,
    }) })
    return 'Trei workeri reali au rămas activi până la Close. După redeschidere, aceleași conversații au primit trei rulări noi și exact trei rezultate.'
  })
})
