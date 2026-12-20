import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { test, expect } from '../fixtures/installed.ts'
import { assertFixtureRun, attachMissionFault, externalCall, startMultiWorkerFault } from '../fixtures/missions-T413-T417.ts'
import { api, journey, readRun } from '../lib/user-journeys.ts'
import { resolvePowerShellHost } from '../lib/windows-powershell-hosts.ts'

const code = 'T413'
const letters = ['A', 'B', 'C'] as const
const titles = letters.map(letter => 'QA T413 worker ' + letter)
const execute = promisify(execFile)
type Birth = { pid: number; parentPid: number; birth: string; image: string }
type Turn = { pid: number; turnId: string; atMs: number }
const imageIs = (row: Birth, expected: string) =>
  path.win32.resolve(row.image).toLowerCase() === path.win32.resolve(expected).toLowerCase()

async function readBirths(shell: string, pids: number[]): Promise<Birth[]> {
  if (pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)) throw new Error('PID QA nevalid.')
  const script = `$ErrorActionPreference='Stop'
$rows=@(foreach($raw in ($env:CODEVALANCHE_T413_WITNESS_PIDS -split ',')){
  $id=[int]$raw
  $p=@(Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = '+$id) -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath -OperationTimeoutSec 2)
  if($p.Count -eq 0){continue}
  if($p.Count -ne 1 -or $null -eq $p[0].CreationDate -or !$p[0].ExecutablePath){throw 'qa_birth_unavailable'}
  [pscustomobject]@{pid=[int]$p[0].ProcessId;parentPid=[int]$p[0].ParentProcessId;birth=$p[0].CreationDate.ToUniversalTime().ToString('o');image=$p[0].ExecutablePath}
})
ConvertTo-Json -Compress -InputObject $rows`
  const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, CODEVALANCHE_T413_WITNESS_PIDS: pids.join(',') }, timeout: 4_000, maxBuffer: 8192, windowsHide: true,
  })
  const rows = JSON.parse(stdout.trim()) as Birth[]
  expect(Array.isArray(rows)).toBe(true)
  expect(rows.every(row => pids.includes(row.pid) && Number.isFinite(Date.parse(row.birth)) && path.win32.isAbsolute(row.image))).toBe(true)
  return rows
}

test('T413 @P2 — Arhivarea oprește agenții activi în cel mult cinci secunde', async ({ app }, info) => {
  test.setTimeout(150_000)
  await journey(info, 'Arhivarea oprește toate cele trei CLI-uri active.', async () => {
    const c = await startMultiWorkerFault(app, code, titles)
    const silentTurns = async () => (await c.journal()).filter(row => row.type === 'turn' && row.mode === 'silent') as Turn[]
    // Fără limită de agenți (regula nativă): toți trei pornesc odată, niciunul nu stă la coadă.
    await expect.poll(async () => {
      const tasks = (await c.overview()).tasks!
      return { working: tasks.filter(task => task.state === 'working').length,
        queued: tasks.filter(task => task.state === 'queued').length, turns: (await silentTurns()).length }
    }, { timeout: 30_000 }).toEqual({ working: 3, queued: 0, turns: 3 })
    const workers: { assignmentId: string; conversationId: string; runId: string; startedAtMs: number; checkout: string }[] = []
    for (const task of (await c.overview()).tasks!) {
      const runs = await c.agentHistory(task.conversationId)
      expect(runs).toHaveLength(1)
      const runId = runs[0]!.runId
      const native = await readRun(app, runId)
      assertFixtureRun(native, c.workspace.id, task.conversationId)
      expect(native.state?.status).toBe('running')
      const { displayPrompt, workspaceRoot } = externalCall(native).input as { displayPrompt?: string; workspaceRoot?: string }
      const letter = letters.find(value => task.title === 'QA T413 worker ' + value)
      expect(letter).toBeDefined()
      expect(displayPrompt).toBe('QA_T413_HOLD_' + letter + '. Remain active until archive.')
      if (typeof workspaceRoot !== 'string') throw new Error('Lipsește checkout-ul workerului.')
      expect(path.relative(c.workspace.rootDir, workspaceRoot).split(path.sep))
        .toEqual(['.creator-worktrees', expect.stringMatching(/^[A-Za-z0-9._-]+$/u)])
      const started = native.events?.find(event => event.kind === 'run.started')
      expect(started).toBeDefined()
      workers.push({ assignmentId: task.assignmentId, conversationId: task.conversationId, runId,
        startedAtMs: Date.parse(started!.ts), checkout: workspaceRoot })
    }
    expect(workers).toHaveLength(3)
    expect(new Set(workers.map(worker => worker.checkout.toLowerCase())).size).toBe(3)
    // Turele pornesc odată, deci jurnalul nu le leagă de un agent anume: fiecare are PID-ul ei și vine după prima rulare.
    const turns = await silentTurns()
    expect(new Set(turns.map(turn => turn.pid)).size).toBe(3)
    for (const turn of turns) {
      expect(turn.turnId).toBe('mission-fixture-turn-' + turn.pid + '-1')
      expect(turn.atMs).toBeGreaterThanOrEqual(Math.min(...workers.map(worker => worker.startedAtMs)))
    }

    const shell = resolvePowerShellHost(5, process.env, app.profileRoot)
    const installation = path.win32.dirname(app.exe)
    const cli = await readBirths(shell, turns.map(turn => turn.pid))
    expect(cli).toHaveLength(3)
    expect(cli.every(row => imageIs(row, path.win32.join(installation, 'resources', 'codevalanche-playlist-mission-cli.exe')))).toBe(true)
    const relay = await readBirths(shell, [...new Set(cli.map(row => row.parentPid))])
    expect(relay).toHaveLength(3)
    expect(relay.every(row => row.parentPid === app.pid && imageIs(row, path.win32.join(installation, 'codevalanche-agent-process-host.exe')))).toBe(true)
    const desktop = await readBirths(shell, [app.pid])
    expect(desktop).toHaveLength(1)
    expect(imageIs(desktop[0]!, app.exe)).toBe(true)
    expect(Date.parse(desktop[0]!.birth)).toBeGreaterThanOrEqual(app.startedAt)
    for (const child of cli) {
      const parent = relay.find(row => row.pid === child.parentPid)!
      expect(Date.parse(child.birth)).toBeGreaterThanOrEqual(Date.parse(parent.birth))
      expect(Date.parse(parent.birth)).toBeGreaterThanOrEqual(Date.parse(desktop[0]!.birth))
      expect(turns.find(turn => turn.pid === child.pid)!.atMs).toBeGreaterThanOrEqual(Date.parse(child.birth))
    }
    expect(await app.pulse()).toMatchObject({ pid: app.pid, runId: c.run.runId, missionScenario: code })
    expect(await c.report()).toEqual([])
    const deadlineMs = 5_000
    const started = performance.now()
    const archived = await api(app, c.route, 'POST', { action: 'archive' })
    expect(archived.state.project.lifecycle).toBe('archived')
    const old = [...cli, ...relay]
    await expect.poll(async () => {
      const [current, ...runs] = await Promise.all([
        readBirths(shell, old.map(row => row.pid)), ...workers.map(worker => readRun(app, worker.runId)),
      ])
      return { live: old.filter(row => current.some(candidate => candidate.pid === row.pid && candidate.birth === row.birth)).length,
        cancelled: runs.filter(run => run.state?.status === 'cancelled').length }
    }, { timeout: Math.max(1, deadlineMs - (performance.now() - started)), intervals: [100, 200] })
      .toEqual({ live: 0, cancelled: 3 })
    const elapsedMs = performance.now() - started
    expect(elapsedMs).toBeLessThanOrEqual(deadlineMs)

    const final = await c.overview()
    expect(final.lifecycle).toBe('archived')
    expect(final.tasks!.map(task => task.assignmentId).sort()).toEqual(c.tasks.map(task => task.assignmentId).sort())
    expect(final.tasks!.map(task => task.state)).toEqual(['stopped', 'stopped', 'stopped'])
    for (const worker of workers) {
      const native = await readRun(app, worker.runId)
      expect(native.events?.filter(event => event.kind === 'run.cancelled')).toHaveLength(1)
      expect((await c.agentHistory(worker.conversationId)).map(row => row.runId)).toEqual([worker.runId])
    }
    expect((await silentTurns()).map(row => row.turnId).sort()).toEqual(turns.map(turn => turn.turnId).sort())
    expect(await c.report()).toEqual([])
    await attachMissionFault(info, c, { workers, turns, elapsedMs,
      observedProcesses: old.map(({ pid, parentPid, birth }) => ({ pid, parentPid, birth })) })
    return 'Cele trei perechi CLI/relay identificate prin PID și ora creării au ieșit în buget.'
  })
})
