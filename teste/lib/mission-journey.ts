import { expect } from '@playwright/test'
import { api, composerInput, createProjectThroughUI, response, send } from './user-journeys.ts'
import type { InstalledApp } from './installed-app.ts'
import { runEnvironment } from './report-files.mjs'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids.ts'
import { sanitizeCodevalancheModelPickerTestId } from '../../app/studio/_components/codevalancheStudioModelPickerGroups'
import type { ProjectsOverviewView } from '../../lib/projects/codevalancheProjectsView.ts'

const offeredModel = 'codex:playlist-missions'
const fixtureConnection = 'cvconn_00000401-0000-4000-8000-000000000401'

export function coordinatorComposer(app: InstalledApp) {
  const main = app.page.locator(':not([data-testid="codevalanche-studio-side-chat"] *)')
  return { input: composerInput(app).and(main), submit: app.page.getByTestId(ids.send).and(main) }
}

export async function startSimulatedMission(app: InstalledApp, code: string, workerTitle: string) {
  const run = runEnvironment()
  expect(app.missionScenario).toBe(code)
  const name = await createProjectThroughUI(app, code)
  const location = new URL(app.page.url())
  const id = location.searchParams.get('workspaceId') ?? ''
  const conversationId = location.searchParams.get('conversationId') ?? ''
  expect(id).not.toBe('')
  expect(conversationId).not.toBe('')
  const projects = (await api(app, '/api/codevalanche/workspaces')).workspaces as Array<{ id: string; name: string; rootDir: string }>
  const matching = projects.filter(row => row.id === id && row.name === name)
  expect(matching).toHaveLength(1)
  const workspace = { id, conversationId, rootDir: matching[0]!.rootDir }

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

  const workspaceRoute = '/api/codevalanche/workspaces/' + encodeURIComponent(id)
  const route = workspaceRoute + '/projects'
  const overview = async () => {
    const reply = await response(app, route + '?view=overview')
    if (reply.status === 409 && reply.data?.error === 'projects_mode_unavailable') return null
    expect(reply.ok).toBe(true)
    expect(reply.data?.ok).toBe(true)
    const view = reply.data.view as ProjectsOverviewView
    expect(view.coordinatorConversationId).toBe(conversationId)
    return view
  }
  await send(app, workspace, 'Run QA_DELEGATE_' + code + ' with its declared worker.')
  await expect.poll(async () => (await overview())?.tasks?.map(task => task.title) ?? [],
    { timeout: 30_000 }).toEqual([workerTitle])
  const worker = (await overview())?.tasks?.[0]
  if (!worker?.assignmentId || !worker.conversationId) throw new Error('Overview nu confirmă agentul delegat.')
  expect(worker.conversationId).not.toBe(conversationId)
  return { run, workspace, worker, route, overview }
}

export async function readCoordinatorMissionRows(app: InstalledApp, { id, conversationId }: { id: string; conversationId: string }) {
  const route = '/api/codevalanche/workspaces/' + encodeURIComponent(id)
    + '/conversations/' + encodeURIComponent(conversationId) + '/report'
  const { report } = await api(app, route)
  expect(report.workspaceId).toBe(id)
  expect(report.entriesTruncated).toBe(false)
  return (report.entries as { id: string; kind: string; body: string }[])
    .filter(row => row.kind === 'agent' && /^message:agent-coordination:missions:[a-f0-9]{32}$/u.test(row.id))
}
