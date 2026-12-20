import { expect, type TestInfo } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { InstalledApp } from '../lib/installed-app.ts'
import { readCoordinatorMissionRows } from '../lib/mission-journey.ts'
import { readMissionJournal } from '../lib/mission-scenario.mjs'
import { assertPlainPath, runEnvironment } from '../lib/report-files.mjs'
import { api, createProjectThroughUI, history, readRun, send } from '../lib/user-journeys.ts'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids.ts'
import { sanitizeCodevalancheModelPickerTestId } from '../../app/studio/_components/codevalancheStudioModelPickerGroups'
import type { ProjectsOverviewView } from '../../lib/projects/codevalancheProjectsView.ts'

type Code = 'T410' | 'T413' | 'T414' | 'T417'
const model = 'codex:playlist-missions'
const connection = 'cvconn_00000401-0000-4000-8000-000000000401'

export async function startMultiWorkerFault(app: InstalledApp, code: Code, titles: string[]) {
  const run = runEnvironment()
  if (process.platform !== 'win32' || ![3, 4].includes(run.lane?.number ?? 0)) throw new Error('Proba cere Windows și profil QA 3 sau 4.')
  expect(app.missionScenario).toBe(code)
  expect(path.resolve(app.profileRoot).toLowerCase()).toBe(path.resolve(run.profileRoot).toLowerCase())
  expect(await app.pulse()).toMatchObject({ testMode: true, runId: run.runId, pid: app.pid, missionScenario: code,
    missionCliIdentity: 'CODEVALANCHE_PLAYLIST_MISSION_CLI_V1' })
  expect(await readMissionJournal(run, code)).toEqual([])

  const name = await createProjectThroughUI(app, code)
  const location = new URL(app.page.url())
  const id = location.searchParams.get('workspaceId')
  const conversationId = location.searchParams.get('conversationId')
  if (!id || !conversationId) throw new Error('Lipsește identitatea proiectului QA.')
  const projects = (await api(app, '/api/codevalanche/workspaces')).workspaces as { id: string; name: string; rootDir: string }[]
  const found = projects.filter(project => project.id === id && project.name === name)
  expect(found).toHaveLength(1)
  const workspace = { id, conversationId, rootDir: found[0]!.rootDir }

  const trigger = app.page.getByTestId(ids.modelTrigger).filter({ visible: true })
  await expect(trigger).toHaveCount(1)
  await trigger.click()
  const all = app.page.getByTestId(ids.allModels)
  if (await all.isVisible()) await all.click()
  const configured = app.page.getByTestId(ids.configuredModel('codex', connection, model))
  const explicit = app.page.getByTestId('codevalanche-model-picker-option-' + sanitizeCodevalancheModelPickerTestId(model))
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
    const saved = await api(app, route, 'POST', { action: 'settings', expectedSettingsRevision: revision,
      patch: { useWorktrees: true } })
    expect(saved.state.project.settings).toMatchObject({ useWorktrees: true, localAccess: true, revision: revision + 1 })
    expect(saved.state.project.settings).not.toHaveProperty('maxParallel')
  }

  const initialized = await send(app, workspace, 'Initialize the owned QA mission ' + code + '.')
  await expect.poll(async () => (await readRun(app, initialized)).state?.status, { timeout: 30_000 }).toBe('finished')
  const settings = await api(app, route)
  expect(settings.presentation.settings.capabilities.worktreesSupported).toBe(true)
  await useWorktrees()
  const delegation = await send(app, workspace, 'Run QA_DELEGATE_' + code + ' with all declared workers.')
  await expect.poll(async () => (await readRun(app, delegation)).state?.status, { timeout: 30_000 }).toBe('finished')
  await expect.poll(async () => ((await overview()).tasks ?? []).map(task => task.title).sort(),
    { timeout: 30_000 }).toEqual([...titles].sort())
  const tasks = (await overview()).tasks!
  expect(new Set(tasks.map(task => task.assignmentId)).size).toBe(titles.length)
  expect(new Set(tasks.map(task => task.conversationId)).size).toBe(titles.length)
  expect(tasks.map(task => task.conversationId)).not.toContain(conversationId)

  return { app, run, code, workspace, route, overview, tasks,
    agentHistory: (agentConversationId: string) => history(app, { ...workspace, conversationId: agentConversationId }),
    coordinatorHistory: () => history(app, workspace),
    journal: () => readMissionJournal(run, code),
    report: () => readCoordinatorMissionRows(app, workspace) }
}
export type MultiWorkerFault = Awaited<ReturnType<typeof startMultiWorkerFault>>

export function assertFixtureRun(result: Awaited<ReturnType<typeof readRun>>, workspace: string, conversation: string) {
  expect(result.state?.workspace).toMatchObject({ id: workspace, conversationId: conversation })
  expect(result.state?.engine?.modelChoice).toMatchObject({ connectionId: connection, modelId: 'playlist-missions', harnessId: 'codex' })
}

export function externalCall(result: Awaited<ReturnType<typeof readRun>>) {
  const calls = result.state?.toolCalls.filter(call => call.capabilityId === 'external_agent.run') ?? []
  expect(calls).toHaveLength(1)
  return calls[0]!
}

export async function attachMissionFault(info: TestInfo, c: MultiWorkerFault, details: Record<string, unknown>) {
  const file = await assertPlainPath(info.outputPath(c.code + '-witness.json'))
  await fs.writeFile(file, JSON.stringify({ case: c.code, qaRunId: c.run.runId,
    workspaceId: c.workspace.id, conversationId: c.workspace.conversationId, ...details }, null, 2) + '\n', { flag: 'wx' })
  await info.attach('Martor ' + c.code, { path: file, contentType: 'application/json' })
}
