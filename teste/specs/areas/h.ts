import { test, expect } from '../../fixtures/installed'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { InstalledApp } from '../../lib/installed-app'
import { api, approveOnce, commandPrompt, composerInput, expectFile, finish, freshConversation, health, history, ids, openConversation, ownedPath, readRun, selectHarness, selectPermission, send, type BaselineProject, type JourneyApp } from '../../lib/user-journeys'

/** Declaration-time skip keeps missing prerequisites outside the installed fixture. */
export function robustnessPrerequisites() {
  test.skip(process.platform !== 'win32',
    'Scenariile Windows așteaptă această platformă. EXE-ul, profilul și CLI-urile sunt verificate de fixture; skip nu este PASS.')
}

export const filesRoute = (workspace: BaselineProject) => `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/files`

export async function createFile(app: JourneyApp, workspace: BaselineProject, relative: string, content: string) {
  await ownedPath(app, path.resolve(workspace.rootDir, relative))
  await api(app, filesRoute(workspace), 'PUT', { path: relative, content, expectedPreviousContentSha256: 'absent' })
  await expectFile(app, workspace, relative, content)
}

export async function replaceFile(app: JourneyApp, workspace: BaselineProject, relative: string, before: string, after: string) {
  await ownedPath(app, path.resolve(workspace.rootDir, relative))
  await api(app, filesRoute(workspace), 'PUT', { path: relative, content: after,
    expectedPreviousContentSha256: createHash('sha256').update(before, 'utf8').digest('hex') })
  await expectFile(app, workspace, relative, after)
}

export async function absentFile(app: JourneyApp, workspace: BaselineProject, relative: string) {
  await ownedPath(app, path.resolve(workspace.rootDir, relative))
  const status = await app.page.evaluate(async route => (await fetch(route, { credentials: 'same-origin', cache: 'no-store' })).status,
    `${filesRoute(workspace)}?${new URLSearchParams({ path: relative })}`)
  expect(status, 'Nicio scriere neaprobată nu trebuie să apară, inclusiv după recuperare.').toBe(404)
}

/** No navigation or selection repair: observe the selection restored by the application. */
export async function selectedProject(app: JourneyApp, workspace: BaselineProject) {
  const focus = app.page.getByTestId('sidebar-project-focus')
  await expect(focus).toHaveAttribute('data-workspace-id', workspace.id, { timeout: 30_000 })
  await expect(focus.getByTestId('sidebar-focus-head')).toContainText(workspace.name)
}

export async function selectedConversation(app: JourneyApp, workspace: BaselineProject) {
  await selectedProject(app, workspace)
  const selected = app.page.getByTestId('sidebar-project-focus')
    .locator(`[data-codevalanche-sidebar-row=${JSON.stringify(workspace.conversationId)}][data-selected]`).filter({ visible: true })
  const heading = app.page.getByRole('heading', { level: 1, name: workspace.conversationTitle, exact: true }).filter({ visible: true })
  await expect(selected.or(heading).first()).toBeVisible({ timeout: 30_000 })
}

export async function closeAndReopen(app: InstalledApp) {
  const previousPid = app.pid
  await health(app)
  const cover = app.page.getByTestId('codevalanche-window-cover-caption')
  const caption = await cover.isVisible() ? cover : app.page.getByTestId('project-tab-bar')
  await caption.getByTestId(ids.windowButton('close')).click({ noWaitAfter: true })
  await app.waitForClose(30_000)
  expect(app.isRunning()).toBe(false)
  await app.restart()
  const pulse = await health(app)
  expect(pulse.pid).toBe(app.pid)
  expect(app.pid).not.toBe(previousPid)
  expect(pulse.started).toBe(true)
}

/** The fixture's own child handle is the only termination authority. */
export async function crashAndRecover(app: InstalledApp) {
  const previousPid = app.pid
  const before = await health(app)
  await app.terminateForTest()
  await expect(app.waitForExit(15_000)).rejects.toThrow(/anormal/u)
  expect(app.isRunning()).toBe(false)
  await app.recoverAfterCrash()
  const after = await health(app)
  expect(after.pid).toBe(app.pid)
  expect(app.pid).not.toBe(previousPid)
  expect(after.runId).toBe(before.runId)
  expect(after.profile).toBe(app.profileName)
  expect(after.started).toBe(true)
}

export async function pendingApproval(app: JourneyApp, code: string) {
  const workspace = await freshConversation(app, 'codex', code)
  await openConversation(app, workspace)
  await selectHarness(app, 'codex')
  await selectPermission(app, 'codex', 'ask')
  const content = `PLAYLIST_${code}_PERMIS_EXPLICIT\n`
  const prompt = commandPrompt('approval.txt', content)
  const runId = await send(app, workspace, prompt)
  await expect.poll(async () => (await readRun(app, runId)).state?.status,
    { timeout: 60_000, intervals: [250, 500] }).toBe('waiting_approval')
  const run = await readRun(app, runId)
  expect(run.state?.pendingApprovalIds.length).toBeGreaterThan(0)
  expect((run.events ?? []).some(event => event.kind === 'approval.requested')).toBe(true)
  await expect(app.page.getByTestId(ids.approvalCard)).toBeVisible()
  await absentFile(app, workspace, 'approval.txt')
  return { workspace, content, prompt, runId }
}

export async function recoverApproval(app: JourneyApp, saved: Awaited<ReturnType<typeof pendingApproval>>) {
  await selectedProject(app, saved.workspace)
  await expect.poll(async () => (await readRun(app, saved.runId)).state?.status,
    { timeout: 30_000, intervals: [250, 500] }).toMatch(/^(interrupted|cancelled|failed)$/u)
  const old = await readRun(app, saved.runId)
  expect(old.state?.pendingApprovalIds).toHaveLength(0)
  expect(old.state?.workspace?.conversationId).toBe(saved.workspace.conversationId)
  await absentFile(app, saved.workspace, 'approval.txt')
  // Restart closes the old native waiter, but intentionally keeps its human
  // question. Test the real restored action rather than hiding that feature.
  await expect(app.page.getByTestId(ids.approvalCard)).toBeVisible()
  const before = new Set((await history(app, saved.workspace)).map(row => row.runId))
  const previousMessages = await app.page.getByTestId(ids.assistantMessage).count()
  await app.page.getByTestId(ids.approvalAllow).click()
  let resumed = ''
  await expect.poll(async () => {
    const fresh = (await history(app, saved.workspace)).filter(row => !before.has(row.runId))
    expect(fresh.length, 'O confirmare restaurată nu trebuie să dubleze tura.').toBeLessThanOrEqual(1)
    resumed = fresh[0]?.runId ?? ''
    return resumed
  }, { timeout: 45_000, intervals: [100, 250, 500] }).not.toBe('')
  expect(resumed).not.toBe(saved.runId)
  await expect.poll(async () => (await readRun(app, saved.runId)).state?.recovery?.handoffRunId).toBe(resumed)
  // The resumed agent must ask through a live waiter; the expired permission
  // is never an automatic grant for the replacement process.
  await expect.poll(async () => (await readRun(app, resumed)).state?.status,
    { timeout: 60_000, intervals: [250, 500] }).toBe('waiting_approval')
  await absentFile(app, saved.workspace, 'approval.txt')
  await approveOnce(app, resumed)
  await expect.poll(async () => (await readRun(app, resumed)).state?.status,
    { timeout: 150_000, intervals: [250, 500, 1000] }).toBe('finished')
  const restored = await readRun(app, resumed)
  expect(restored.state?.workspace?.id).toBe(saved.workspace.id)
  expect(restored.state?.workspace?.conversationId).toBe(saved.workspace.conversationId)
  expect(restored.state?.engine?.modelChoice?.harnessId).toBe('codex')
  await expectFile(app, saved.workspace, 'approval.txt', saved.content)
  await expect.poll(() => app.page.getByTestId(ids.assistantMessage).count()).toBeGreaterThan(previousMessages)
  await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(/\S/u)
  await expect(app.page.getByTestId(ids.approvalCard)).not.toBeVisible()
  // A fresh explicit request must still need its own approval.
  await openConversation(app, saved.workspace)
  await selectHarness(app, 'codex')
  await selectPermission(app, 'codex', 'ask')
  const nextContent = saved.content + 'AFTER_RECOVERY\n'
  const next = await send(app, saved.workspace, commandPrompt('approval.txt', nextContent))
  expect(next).not.toBe(saved.runId)
  expect(next).not.toBe(resumed)
  await expect.poll(async () => (await readRun(app, next)).state?.status,
    { timeout: 60_000, intervals: [250, 500] }).toBe('waiting_approval')
  await expectFile(app, saved.workspace, 'approval.txt', saved.content)
  await approveOnce(app, next)
  await finish(app, next, 'codex')
  await expectFile(app, saved.workspace, 'approval.txt', nextContent)
  expect((await readRun(app, saved.runId)).state?.status).toMatch(/^(interrupted|cancelled|failed)$/u)
}

export async function durableDraft(app: JourneyApp, workspace: BaselineProject, body: string) {
  await composerInput(app).fill(body)
  await expect.poll(async () => {
    const state = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/studio-ui-state`)
    expect(state.workspaceId).toBe(workspace.id)
    return state.composerDrafts?.[workspace.conversationId]?.body
  }, { timeout: 15_000, intervals: [100, 250, 500] }).toBe(body)
}

export async function restoredDraft(app: JourneyApp, workspace: BaselineProject, body: string) {
  await selectedConversation(app, workspace)
  await expect(composerInput(app)).toHaveValue(body, { timeout: 30_000 })
  const state = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/studio-ui-state`)
  expect(state.workspaceId).toBe(workspace.id)
  expect(state.composerDrafts?.[workspace.conversationId]?.body).toBe(body)
  await expect(app.page.getByTestId(ids.userMessage).filter({ visible: true })).toHaveCount(0)
}
