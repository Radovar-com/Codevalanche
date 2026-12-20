import { expect, type TestInfo } from '@playwright/test'
import { randomUUID, createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { api, createProjectThroughUI, enterGuest, home, modelsInventory, openConversation, ownedPath, project, permissionId, type BaselineProject, type Harness, type JourneyApp } from '../../lib/user-journeys'
import { pickPlaylistNativeModel, pickPlaylistOfferedModel } from '../../lib/models-response'
import { createCodevalancheNativePermissionFromCatalog } from '../../../lib/ai/codevalancheNativePermission'
import { readCodevalancheStudioNativePermissionCatalog } from '../../../app/studio/_components/codevalancheStudioNativePermissionModel'
import type { CodevalancheDesktopAutomation, CodevalancheDesktopAutomationRun, CodevalancheDesktopAutomationTrigger } from '../../../lib/desktop/codevalancheDesktopAutomationTypes'

export const labels = {
  name: /^(Name|Nume)$/u,
  description: /^(Description \(optional\)|Descriere \(opțional\))$/u,
  instructions: /^(Instructions|Instrucțiuni)$/u,
  save: /^(Save|Salvează)$/u,
  cancel: /^(Cancel|Anulează)$/u,
  edit: /^(Edit|Editează)$/u,
  saveChanges: /^(Save changes|Salvează modificările)$/u,
  schedule: /^(Schedule|Programare)$/u,
  daily: /^(Daily|Zilnic)$/u,
  hourly: /^(Hourly|Din oră în oră)$/u,
}

export async function evidence(info: TestInfo, name: string, value: unknown) {
  await info.attach(name, { body: Buffer.from(JSON.stringify(value, null, 2)), contentType: 'application/json' })
}

/** Negative responses are read from the app's authenticated same-origin API, never mocked. */
export async function raw(app: JourneyApp, route: string, method = 'GET', body?: unknown) {
  if (!route.startsWith('/api/')) throw Error('Ruta trebuie să aparțină aplicației.')
  return app.page.evaluate(async ({ route, method, body }) => {
    const result = await fetch(route, { method, credentials: 'same-origin', cache: 'no-store',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
    return { status: result.status, ok: result.ok, data: await result.json() }
  }, { route, method, body })
}

export async function mission(app: JourneyApp, code: string): Promise<BaselineProject> {
  const name = await createProjectThroughUI(app, code)
  const url = new URL(app.page.url())
  const id = url.searchParams.get('workspaceId')!, conversationId = url.searchParams.get('conversationId')!
  expect(id).toBeTruthy(); expect(conversationId).toBeTruthy()
  const row = (await api(app, '/api/codevalanche/workspaces')).workspaces.find((entry: any) => entry.id === id)
  expect(row?.name).toBe(name)
  await ownedPath(app, row.rootDir)
  const conversations = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(id)}/conversations`)).conversations
  const coordinator = conversations.find((entry: any) => entry.id === conversationId)
  expect(coordinator?.coordinatorIntent).toEqual({ admittedRunId: null })
  return { key: code.toLowerCase(), name, id, rootDir: row.rootDir, conversationId, conversationTitle: coordinator.title, markerPath: '' }
}

export function missionRoute(workspace: BaselineProject) { return `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/projects` }
export async function memory(app: JourneyApp, workspace: BaselineProject, name?: string) {
  const query = new URLSearchParams({ view: name ? 'memory_file' : 'memory', conversationId: workspace.conversationId, ...(name ? { name } : {}) })
  return (await api(app, `${missionRoute(workspace)}?${query}`)).view
}
export async function openMemory(app: JourneyApp) {
  await app.page.getByTestId('coordinator-chat-header-row').getByRole('button').click()
  await app.page.getByRole('menuitem', { name: /^(Memory|Memorie)$/u }).click()
  const dialog = app.page.getByRole('dialog').filter({ has: app.page.locator('#projects-instructions') })
  await expect(dialog.locator('#projects-instructions')).toBeVisible()
  return dialog
}
export async function saveInstructions(app: JourneyApp, workspace: BaselineProject, text: string) {
  const before = await memory(app, workspace)
  const dialog = await openMemory(app)
  await dialog.locator('#projects-instructions').fill(text)
  await dialog.getByRole('button', { name: labels.save }).click()
  await expect.poll(async () => (await memory(app, workspace)).instructions.text).toBe(text)
  const after = await memory(app, workspace)
  expect(after.instructions.revision).toBeGreaterThan(before.instructions.revision)
  return { before, after }
}
export async function saveMemoryFile(app: JourneyApp, workspace: BaselineProject, name: string, text: string) {
  const dialog = app.page.getByRole('dialog').filter({ has: app.page.locator('#projects-instructions') })
  if (name === 'MEMORY.md') await dialog.getByRole('button', { name, exact: true }).click()
  else {
    await dialog.getByRole('button', { name: /^(New memory file|New topic|Fișier de memorie nou)$/u }).click()
    await dialog.getByLabel(/^(File name \(\.md\)|Topic name \(\.md\)|Numele fișierului \(\.md\))$/u).fill(name)
  }
  await dialog.locator('#projects-memory-file').fill(text)
  await dialog.getByRole('button', { name: labels.save }).click()
  await expect.poll(async () => (await memory(app, workspace, name))?.content).toBe(text)
  const result = await memory(app, workspace, name)
  expect(result.version).toBe(createHash('sha256').update(text, 'utf8').digest('hex'))
  expect(result.path).toBe(`docs/project-memory/${name}`)
  const file = await ownedPath(app, path.join(workspace.rootDir, result.path))
  expect(await fs.readFile(file, 'utf8')).toBe(text)
  return result
}

export const automationRoute = '/api/codevalanche-desktop/automations'
export type Job = { workspace: BaselineProject; automation: CodevalancheDesktopAutomation; token: string; filename: string }
export async function listJobs(app: JourneyApp, workspace: BaselineProject) {
  return api(app, `${automationRoute}?${new URLSearchParams({ workspaceRoot: workspace.rootDir })}`)
}
export async function savedJob(app: JourneyApp, job: Job): Promise<CodevalancheDesktopAutomation> {
  const rows = (await listJobs(app, job.workspace)).items.filter((item: any) => item.automation.id === job.automation.id)
  expect(rows).toHaveLength(1)
  return rows[0].automation
}
export async function createJob(app: JourneyApp, code: string, harness: Harness = 'codex', options: { trigger?: CodevalancheDesktopAutomationTrigger; instructions?: string; enabled?: boolean; workspace?: BaselineProject } = {}): Promise<Job> {
  const workspace = options.workspace ?? await project(app, harness === 'codex' ? 'alfa' : 'beta')
  const inventory = await modelsInventory(app)
  const connections = inventory!.entries.filter(row => row.harnessId === harness && row.kind === 'native_account' && row.method === 'official_login')
  expect(connections).toHaveLength(1)
  const connection = connections[0]!, model = pickPlaylistNativeModel(connection, harness)
  const liveModels = await raw(app, '/api/codevalanche-desktop/models?fresh=1')
  expect(liveModels.ok).toBe(true)
  const offered = pickPlaylistOfferedModel(liveModels.data, model.modelId, harness)
  const connectionId = offered.choice.connectionId
  const token = `PLAYLIST_${code}_${randomUUID().replaceAll('-', '')}`
  const filename = `${code.toLowerCase()}-${randomUUID().slice(0, 8)}.txt`
  const permissionResponse = await raw(app, '/api/codevalanche-desktop/permissions?' + new URLSearchParams({
    workspaceRoot: workspace.rootDir, modelId: model.modelId, harnessId: harness, connectionId,
  }))
  expect(permissionResponse.ok).toBe(true)
  const permission = createCodevalancheNativePermissionFromCatalog({
    catalog: readCodevalancheStudioNativePermissionCatalog(permissionResponse.data), harnessId: harness, profileId: permissionId(harness, 'full'),
  })
  expect(permission).toEqual(harness === 'codex'
    ? { contractId: 'codex', value: ':danger-full-access', native: { permissions: ':danger-full-access' } }
    : { contractId: 'claude-code', value: 'bypassPermissions', native: { permissionMode: 'bypassPermissions' } })
  const instructions = options.instructions ?? `In the current project root create the single file ${filename} containing exactly ${token} followed by one newline. Do not change any other file, do not use network, do not create subagents. Reply exactly ${token}.`
  const created = await api(app, automationRoute, 'POST', {
    workspaceRoot: workspace.rootDir, name: `Playlist ${code} ${randomUUID().slice(0, 8)}`, description: `Definiție ${code}`,
    instructions, trigger: options.trigger ?? { type: 'manual' }, modelId: model.modelId, connectionId,
    harnessId: harness, reasoningEffort: null, nativePermission: permission, enabled: options.enabled ?? true,
  })
  const automation = created.automation as CodevalancheDesktopAutomation
  expect(automation.id).toMatch(/^[A-Za-z0-9_.-]+$/u)
  expect(automation.revision).toBe(1)
  expect(automation).toMatchObject({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir, modelId: model.modelId, connectionId, harnessId: harness, nativePermission: permission, instructions })
  const job = { workspace, automation, token, filename }
  expect(await savedJob(app, job)).toEqual(automation)
  expect((await runs(app, job)).runs).toEqual([])
  return job
}
export async function openJobs(app: JourneyApp, workspace: BaselineProject) {
  await home(app)
  await app.page.getByTestId('sidebar-board-automations').click()
  const board = app.page.getByTestId('board-automations')
  await expect(board).toBeVisible()
  await board.getByRole('combobox', { name: /^(Runs in|Rulează în)$/u }).click()
  await app.page.getByRole('option', { name: workspace.name, exact: true }).click()
  return board
}
export function card(app: JourneyApp, job: Job) {
  // The status node carries the persisted automation id; ascend only to its real Card.
  return app.page.getByTestId(`automation-status-${job.automation.id}`).locator('xpath=ancestor::div[@data-slot="card"][1]')
}
export async function editJob(app: JourneyApp, job: Job) {
  await openJobs(app, job.workspace)
  await card(app, job).getByRole('button', { name: labels.edit, exact: true }).click()
  const board = app.page.getByTestId('board-automations')
  await expect(board.getByLabel(labels.instructions)).toHaveValue(job.automation.instructions)
  return board
}
export async function saveJobForm(app: JourneyApp, job: Job) {
  await app.page.getByTestId('board-automations').getByRole('button', { name: labels.saveChanges }).click()
  await expect(app.page.getByTestId('board-automations').getByLabel(labels.instructions)).toHaveCount(0)
  return savedJob(app, job)
}
export async function patchJob(app: JourneyApp, job: Job, patch: Record<string, unknown>) {
  return (await api(app, `${automationRoute}/${encodeURIComponent(job.automation.id)}`, 'PATCH', { workspaceRoot: job.workspace.rootDir, ...patch })).automation as CodevalancheDesktopAutomation
}
export async function runs(app: JourneyApp, job: Job): Promise<{ runs: CodevalancheDesktopAutomationRun[]; occurrences: any[] }> {
  const query = new URLSearchParams({ workspaceRoot: job.workspace.rootDir, automationId: job.automation.id, limit: '120' })
  return await api(app, `${automationRoute}/runs?${query}`) as any
}
export async function runNow(app: JourneyApp, job: Job) {
  const before = new Set((await runs(app, job)).runs.map(run => run.runId))
  await openJobs(app, job.workspace)
  await app.page.getByTestId(`automation-run-now-${job.automation.id}`).click()
  let admitted: CodevalancheDesktopAutomationRun | undefined
  await expect.poll(async () => {
    const fresh = (await runs(app, job)).runs.filter(run => !before.has(run.runId))
    expect(fresh.length).toBeLessThanOrEqual(1)
    admitted = fresh[0]
    return admitted?.runId
  }, { timeout: 30_000, intervals: [250, 500, 1000] }).toBeTruthy()
  expect(admitted!.automationId).toBe(job.automation.id)
  expect(admitted!.triggerFired).toBe('manual')
  return admitted!
}
export async function terminal(app: JourneyApp, job: Job, runId: string) {
  let result: CodevalancheDesktopAutomationRun | undefined
  await expect.poll(async () => {
    result = (await runs(app, job)).runs.find(run => run.runId === runId)
    return result?.outcome
  }, { timeout: 180_000, intervals: [500, 1000, 2000] }).toMatch(/^(success|waiting_review|failed|canceled|no_findings|skipped)$/u)
  expect(result, 'Rularea exactă nu trebuie să dispară din istoric.').toBeDefined()
  expect(result!.finishedAt).toBeTruthy()
  expect(Number.isFinite(Date.parse(result!.finishedAt!))).toBe(true)
  return result!
}
export async function successful(app: JourneyApp, job: Job, runId: string) {
  const result = await terminal(app, job, runId)
  expect(result.outcome, result.error).toBe('success')
  expect(result.summary).toContain(job.token)
  expect(result.definition).toMatchObject({ automationId: job.automation.id, revision: job.automation.revision, instructions: job.automation.instructions, modelId: job.automation.modelId, connectionId: job.automation.connectionId, harnessId: job.automation.harnessId, nativePermission: job.automation.nativePermission })
  expect(result.agentRunId).toBeTruthy()
  expect(result.conversationId).toBeTruthy()
  expect(result.nativeDelivery?.deliveryId).toBeTruthy()
  expect(result.nativeAuthority?.authorityId).toBeTruthy()
  // Local automations write into this owned workspace; worktree evidence must remain in the test profile too.
  const root = result.worktreePath ?? job.workspace.rootDir
  const file = await ownedPath(app, path.join(root, job.filename))
  expect(await fs.readFile(file, 'utf8')).toBe(`${job.token}\n`)
  return result
}
export async function showHistory(app: JourneyApp, job: Job, result: CodevalancheDesktopAutomationRun) {
  await openJobs(app, job.workspace)
  await card(app, job).getByTestId('automation-toggle-runs').click()
  await expect(app.page.getByTestId(`automation-run-group-${result.rootRunId ?? result.runId}`)).toContainText(result.summary!)
  await expect(app.page.getByTestId(`automation-run-outcome-${result.runId}`)).toHaveText(/^(Succeeded|Success|Succes|Reușit|Reușită)$/u)
}
export async function restore(app: JourneyApp) { await app.restart(); await enterGuest(app) }

/** Use the application's reported zone with the actual wall clock. Never change either clock. */
export function futureDailyTime(timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(Date.now() + 6 * 60 * 60_000))
  return `${parts.find(part => part.type === 'hour')!.value}:${parts.find(part => part.type === 'minute')!.value}`
}
