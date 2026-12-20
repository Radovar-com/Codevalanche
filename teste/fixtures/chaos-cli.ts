import { expect, type TestInfo } from '@playwright/test'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { InstalledApp } from '../lib/installed-app.ts'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { assertPlainPath, runEnvironment } from '../lib/report-files.mjs'
import {
  api, composerInput, expectFile, freshConversation, health, history, ids,
  openConversation, ownedPath, readRun, seedBaseline, send,
  type BaselineProject,
} from '../lib/user-journeys.ts'
import { joinCodevalancheAssistantDeltaChunks } from '../../lib/agent/codevalancheAgentRunAnswerText.ts'
import { sanitizeCodevalancheModelPickerTestId } from '../../app/studio/_components/codevalancheStudioModelPickerGroups.ts'

const cases = {
  T801: { fault: 'QA_T801_SILENT', mode: 'silent' },
  T802: { fault: 'QA_T802_CRASH', mode: 'crash_mid_turn' },
  T803: { fault: 'QA_T803_BAD_JSON', mode: 'invalid_json' },
} as const
type Case = keyof typeof cases
type Run = Awaited<ReturnType<typeof readRun>>
type Turn = { type: 'turn'; pid: number; seq: number; turnId: string; mode: string }
type Exit = { type: 'exit'; pid: number; seq: number; reason: string }
type JournalRow = Turn | Exit

const offer = 'codex:playlist-missions'
const connection = 'cvconn_00000401-0000-4000-8000-000000000401'
export const normalReply = 'MISSION_FIXTURE_OK'
export const partialReply = 'QA_T802_PARTIAL'
async function selectFixture(app: InstalledApp) {
  const trigger = app.page.getByTestId(ids.modelTrigger).filter({ visible: true })
  await expect(trigger).toHaveCount(1)
  await trigger.click()
  const all = app.page.getByTestId(ids.allModels)
  if (await all.isVisible()) await all.click()
  const configured = app.page.getByTestId(ids.configuredModel('codex', connection, offer))
  const explicit = app.page.getByTestId('codevalanche-model-picker-option-' + sanitizeCodevalancheModelPickerTestId(offer))
  await expect(configured.or(explicit).first()).toBeVisible()
  await (await configured.isVisible() ? configured : explicit).click()
  await expect(app.page.getByTestId(ids.modelMenu)).not.toBeVisible()
  await expect(trigger).toHaveAttribute('aria-label', /QA Missions Codex/u)
}

function expectRunScope(run: Run, workspace: BaselineProject) {
  expect(run.state?.workspace).toMatchObject({ id: workspace.id, conversationId: workspace.conversationId })
  expect(run.state?.engine?.modelChoice).toMatchObject({ harnessId: 'codex', connectionId: connection, modelId: 'playlist-missions' })
  expect(run.state?.pendingApprovalIds).toEqual([])
}

export function streamedAnswer(run: Run, beforeSeq = Number.POSITIVE_INFINITY) {
  const chunks = (run.events ?? []).flatMap(event => {
    if (event.kind !== 'tool.stdout' || event.seq >= beforeSeq) return []
    const payload = event.payload as { capabilityId?: string; chunk?: unknown }
    return payload.capabilityId === 'external_agent.run' && typeof payload.chunk === 'string' ? [payload.chunk] : []
  })
  return joinCodevalancheAssistantDeltaChunks(chunks)
}

export async function startChaos(app: InstalledApp, code: Case) {
  const run = runEnvironment()
  const lane = run.lane?.number
  if (lane !== 3 && lane !== 4) throw new Error('CLI Haos cere banda QA 3 sau 4.')
  expect(app.chaosScenario).toBe(code)
  const profile = `creator-desktop-test-${lane}`
  expect(path.resolve(app.profileRoot)).toBe(path.resolve(run.profileRoot))
  const pulse = await health(app)
  expect(pulse).toMatchObject({ pid: app.pid, profile, runId: run.runId, chaosScenario: code,
    missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1', rustActive: true, nodeRunning: false })

  const { fault, mode } = cases[code]
  const recover = `QA_${code}_RECOVER`
  const readJournal = () => readMissionJournal(run, code) as Promise<JournalRow[]>
  const directory = await assertPlainPath(path.join(run.profileRoot, 'control', 'missions-cli', run.runId, code))
  const scenarioFile = await assertPlainPath(path.join(directory, 'scenario.json'))
  const stat = await fs.stat(scenarioFile)
  if (!stat.isFile() || stat.size > 16 * 1024) throw new Error('Scenariu CLI QA nevalid.')
  const staged = JSON.parse(await fs.readFile(scenarioFile, 'utf8'))
  expect(staged).toMatchObject({ schema: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_V1', runId: run.runId,
    scenarioId: code, mode: 'normal' })
  expect(staged.rules).toEqual([{ contains: recover, mode: 'normal' }, { contains: fault, mode }])

  await seedBaseline(app, false)
  const workspace = await freshConversation(app, 'codex', code)
  const workspaceRoute = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}`
  const marker = `${code.toLowerCase()}-martor.txt`
  const contents = `${code} martor șțâîă 🧪\r\nLinia a doua.\r\n`
  const physical = () => ownedPath(app, path.join(workspace.rootDir, marker))
  await physical()
  await api(app, `${workspaceRoute}/files`, 'PUT', { path: marker, content: contents, expectedPreviousContentSha256: 'absent' })
  const sha = async () => createHash('sha256').update(await fs.readFile(await physical())).digest('hex')
  const hash = createHash('sha256').update(contents, 'utf8').digest('hex')
  expect(await sha()).toBe(hash)
  const report = async () => {
    const { report } = await api(app, `${workspaceRoute}/conversations/${encodeURIComponent(workspace.conversationId)}/report`)
    expect(report.workspaceId).toBe(workspace.id)
    expect(report.entriesTruncated).not.toBe(true)
    return report.entries as { kind: string; body: string }[]
  }
  const userPrompts = async () => (await report()).filter(row => row.kind === 'user').map(row => row.body.trim())
  const answers = async () => (await report()).filter(row => row.kind === 'agent').map(row => row.body.trim())

  await openConversation(app, workspace)
  await selectFixture(app)
  expect(await history(app, workspace)).toEqual([])
  expect(await readJournal()).toEqual([])
  const runId = await send(app, workspace, fault)
  const turns = async () => (await readJournal()).filter((row): row is Turn => row.type === 'turn')
  await expect.poll(async () => (await turns()).map(row => row.mode), { timeout: 30_000 }).toEqual([mode])
  const firstTurn = (await turns())[0]!

  return {
    runId,
    firstTurn,
    answers,
    async settle(statuses: readonly string[]) {
      let result: Run | undefined
      await expect.poll(async () => {
        result = await readRun(app, runId)
        return statuses.includes(result.state?.status ?? '')
      }, { timeout: 30_000, intervals: [100, 250, 500] }).toBe(true)
      expectRunScope(result!, workspace)
      expect(result!.events?.filter(event => event.kind === 'run.finished')).toHaveLength(0)
      await expect(app.page.getByTestId(ids.stop)).not.toBeVisible()
      await expect(composerInput(app)).toBeEditable()
      return result!
    },
    async crashExit() {
      await expect.poll(async () => (await readJournal())
        .filter((row): row is Exit => row.type === 'exit' && row.pid === firstTurn.pid)
        .map(({ type, pid, seq, reason }) => ({ type, pid, seq, reason })), { timeout: 10_000 })
        .toEqual([{ type: 'exit', pid: firstTurn.pid, seq: firstTurn.seq + 1, reason: 'crash' }])
    },
    async reopen() {
      await openConversation(app, workspace)
      expect(new URL(app.page.url()).searchParams.get('conversationId')).toBe(workspace.conversationId)
      await expect.poll(userPrompts).toEqual([fault])
      expect((await history(app, workspace)).map(row => row.runId)).toEqual([runId])
      await expectFile(app, workspace, marker, contents)
      expect(await sha()).toBe(hash)
    },
    async recover(info: TestInfo, first: Run, earlierAnswers: string[] = []) {
      await selectFixture(app)
      const nextId = await send(app, workspace, recover)
      expect(nextId).not.toBe(runId)
      let next: Run | undefined
      await expect.poll(async () => {
        next = await readRun(app, nextId)
        return next.state?.status
      }, { timeout: 30_000 }).toBe('finished')
      expectRunScope(next!, workspace)
      expect(next!.events?.filter(event => event.kind === 'run.finished')).toHaveLength(1)
      await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody)).toHaveText(normalReply)
      await expect.poll(answers).toEqual([...earlierAnswers, normalReply])
      await expect.poll(userPrompts).toEqual([fault, recover])
      expect((await history(app, workspace)).map(row => row.runId).sort()).toEqual([runId, nextId].sort())
      await expect.poll(async () => (await health(app)).activeRuns).toBe(0)
      expect(await sha()).toBe(hash)
      const evidence = await readJournal()
      const admitted = evidence.filter((row): row is Turn => row.type === 'turn')
      expect(admitted.map(row => row.mode).sort()).toEqual([mode, 'normal'].sort())
      const normal = admitted.find(row => row.mode === 'normal')!
      expect([normal.pid, normal.turnId]).not.toEqual([firstTurn.pid, firstTurn.turnId])
      if (mode === 'crash_mid_turn') expect(normal.pid).not.toBe(firstTurn.pid)
      const witness = await assertPlainPath(info.outputPath('chaos-evidence.json'))
      await fs.writeFile(witness, JSON.stringify({
        case: code, qaRunId: run.runId, workspaceId: workspace.id, conversationId: workspace.conversationId,
        runs: [{ id: runId, status: first.state?.status }, { id: nextId, status: next!.state?.status }],
        fixtureJournal: evidence, witnessSha256: hash,
      }, null, 2) + '\n', { flag: 'wx' })
      await info.attach('Dovadă CLI Haos și integritate', { contentType: 'application/json', path: witness })
    },
  }
}
