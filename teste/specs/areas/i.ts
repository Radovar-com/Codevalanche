import { expect, test } from '../../fixtures/installed'
import fs from 'node:fs/promises'
import path from 'node:path'
import { copyViteFixtureDependencies } from '../../lib/server-fixture'
import { managedServerIdentity } from '../../lib/managed-server-identity'
import type { Server } from './f'
import { ownedPath } from '../../lib/user-journeys'
import { api, enterGuest, freshConversation, openConversation, selectHarness, selectPermission, send, finish, ids, readRun, commandPrompt, expectFile, approveOnce, approvalCount, permissionId, type JourneyApp, type Harness, type BaselineProject } from '../../lib/user-journeys'

export async function prepare(app: JourneyApp, harness: Harness, code: string) {
  const w = await freshConversation(app, harness, code)
  await openConversation(app, w)
  const sideClose = app.page.getByTestId('codevalanche-pane-close-chat')
  if (await sideClose.isVisible()) await sideClose.click()
  await selectHarness(app, harness)
  await selectPermission(app, harness, 'full')
  return w
}
export const route = (w: Pick<BaselineProject, 'id'>) => `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}`
export async function raw(app: JourneyApp, target: string) {
  if (!target.startsWith('/api/')) throw Error('Doar ruta same-origin a aplicației este permisă.')
  return app.page.evaluate(async target => {
    const response = await fetch(target, { credentials: 'same-origin', cache: 'no-store' })
    return { status: response.status, ok: response.ok, body: await response.json() }
  }, target)
}
export async function report(app: JourneyApp, w: BaselineProject) {
  const answer = await api(app, `${route(w)}/conversations/${encodeURIComponent(w.conversationId)}/report`)
  expect(answer.report.workspaceId).toBe(w.id)
  expect(answer.report.entriesTruncated).not.toBe(true)
  return answer.report.entries as { kind: string; body: string }[]
}
export async function exactReply(app: JourneyApp, w: BaselineProject, harness: Harness, marker: string) {
  const prompt = `Reply exactly ${marker}. Do not use tools or change files.`
  const runId = await send(app, w, prompt)
  const result = await finish(app, runId, harness)
  await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(marker)
  await expect.poll(async () => (await report(app, w)).filter(row => row.kind === 'agent' && row.body.trim() === marker).length).toBe(1)
  expect(result.state?.workspace?.id).toBe(w.id)
  expect(result.state?.workspace?.conversationId).toBe(w.conversationId)
  return runId
}
export async function settings(app: JourneyApp, section = 'providers') {
  await enterGuest(app)
  await app.page.getByTestId(ids.sidebar).getByRole('button', { name: /^(Settings|Setări)$/u }).click()
  await app.page.locator('#codevalanche-settings-tab-' + section).click()
}
export async function wizard(app: JourneyApp) {
  await settings(app)
  await app.page.getByTestId('settings-ai-add').click()
  await expect(app.page.getByTestId('ai-connection-wizard')).toHaveAttribute('data-step', 'choose')
  return app.page.getByTestId('ai-connection-wizard')
}
export async function newHub(app: JourneyApp, name: string) {
  await enterGuest(app)
  await app.page.getByTestId('project-tab-home').click()
  await app.page.getByTestId('sidebar-board-missions').click()
  await app.page.getByTestId('board-missions').getByTestId(ids.newProject).click()
  await expect(app.page.getByTestId(ids.projectDialog)).toBeVisible()
  await app.page.getByTestId(ids.projectName).fill(name)
  return app.page.getByTestId(ids.projectDialog)
}
export async function created(app: JourneyApp, name: string) {
  await app.page.getByTestId(ids.projectCreate).click()
  await expect(app.page.getByTestId(ids.projectDialog)).toHaveCount(0, { timeout: 45_000 })
  const rows = (await api(app, '/api/codevalanche/workspaces')).workspaces.filter((row: { name: string }) => row.name === name)
  expect(rows).toHaveLength(1)
  return rows[0] as { id: string; name: string; rootDir: string }
}
export async function iconMap(app: JourneyApp) {
  const answer = await api(app, '/api/codevalanche/studio-ui-state')
  return JSON.parse(answer.studioUiState.rendererPreferences['codevalanche-studio:project-icons:v1'] ?? '{}')
}
export async function interrupted(app: JourneyApp, harness: Harness, code: string) {
  const w = await prepare(app, harness, code)
  const marker = `PARTIAL_${code}`
  const prompt = `Begin your answer with ${marker}, then write 300 long numbered paragraphs about testing a fictional calculator. Do not use tools or modify files. Do not finish early.`
  const runId = await send(app, w, prompt)
  const body = app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()
  await expect(body).toContainText(marker, { timeout: 60_000 })
  expect((await readRun(app, runId)).state?.status).toBe('running')
  const partial = (await body.innerText()).trim()
  expect(partial.length).toBeGreaterThan(marker.length)
  return { w, runId, partial, marker }
}
/** Deliberate quota failure only in the owned renderer and for one non-secret preference family. */
export async function denyStorage(app: JourneyApp, prefix: 'codevalanche-studio:composer-draft:v2:' | 'codevalanche-studio:project-icons:v1') {
  await app.page.evaluate(prefix => {
    const original = Storage.prototype.setItem
    const fault = { hits: 0, restore: () => { Storage.prototype.setItem = original } }
    ;(window as any).__playlistIStorageFault = fault
    Storage.prototype.setItem = function(key: string, value: string) {
      if (key.startsWith(prefix)) { fault.hits++; throw new DOMException('Playlist synthetic quota refusal', 'QuotaExceededError') }
      return original.call(this, key, value)
    }
  }, prefix)
}
export async function restoreStorage(app: JourneyApp) {
  return app.page.evaluate(() => { const fault = (window as any).__playlistIStorageFault; fault.restore(); return fault.hits as number })
}
export async function approvalAfterRestart(app: JourneyApp, harness: Harness, code: string) {
  const w = await prepare(app, harness, code)
  await selectPermission(app, harness, 'ask')
  await app.restart(); await openConversation(app, w)
  await expect(app.page.getByTestId(ids.permissionTrigger)).toHaveAttribute('data-permission-mode', permissionId(harness, 'ask'))
  const allowFile = `${code.toLowerCase()}-allow.txt`, denyFile = `${code.toLowerCase()}-deny.txt`
  const allowed = await send(app, w, commandPrompt(allowFile, `${code}_ALLOWED\n`))
  await expect.poll(async () => (await readRun(app, allowed)).state?.pendingApprovalIds.length, { timeout: 60_000 }).toBeGreaterThan(0)
  expect((await raw(app, `${route(w)}/files?path=${allowFile}`)).status).toBe(404)
  await approveOnce(app, allowed)
  const result = await finish(app, allowed, harness)
  expect(approvalCount(result)).toBeGreaterThan(0)
  await expectFile(app, w, allowFile, `${code}_ALLOWED\n`)
  const denied = await send(app, w, commandPrompt(denyFile, `${code}_MUST_NOT_EXIST\n`) + `\nIf permission is denied, do not retry, use another tool or write the file. Reply exactly DENIED_${code}.`)
  await expect.poll(async () => (await readRun(app, denied)).state?.pendingApprovalIds.length, { timeout: 60_000 }).toBeGreaterThan(0)
  expect((await raw(app, `${route(w)}/files?path=${denyFile}`)).status).toBe(404)
  await app.page.getByTestId(ids.approvalDeny).click()
  const refused = await finish(app, denied, harness)
  expect(approvalCount(refused)).toBeGreaterThan(0)
  expect(refused.state?.pendingApprovalIds).toHaveLength(0)
  await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(`DENIED_${code}`)
  expect((await raw(app, `${route(w)}/files?path=${denyFile}`)).status).toBe(404)
  await app.restart()
  await expectFile(app, w, allowFile, `${code}_ALLOWED\n`)
  expect((await raw(app, `${route(w)}/files?path=${denyFile}`)).status).toBe(404)
  expect((await readRun(app, denied)).state?.status).toBe('finished')
}
export async function requireDedicatedAnthropic(app: JourneyApp) {
  const { modelsInventory } = await import('../../lib/user-journeys')
  const found = (await modelsInventory(app)).entries.filter(row => row.driverId === 'anthropic' && row.kind === 'api_key' && row.label === 'Playlist dedicated Claude key')
  test.skip(found.length === 0, 'Așteaptă conexiunea API dedicată deja pregătită în creator-desktop-test; nu se introduce nicio cheie în trace.')
  expect(found).toHaveLength(1)
  return found[0]!
}

/** Separate preparation for these regressions; never alias an F/P1 fixture code. Only the real agent starts Preview. */
export async function startRegressionServer(app: JourneyApp, harness: Harness, code: 'T227' | 'T301' | 'T306'):
  Promise<Server & { firstPrompt: string; firstReply: string; firstRunId: string }> {
  if (code !== 'T227' && code !== 'T301' && code !== 'T306') throw Error('Codul nu are un proiect Preview declarat în zona I.')
  const workspace = await freshConversation(app, harness, code)
  const previewRoute = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/preview`
  const before = (await api(app, previewRoute)).session
  expect(before.workspaceId).toBe(workspace.id)
  expect(before.status).toBe('idle')
  expect(before.pid).toBeNull()
  const directory = new URL('../../date/vite-server/', import.meta.url)
  const marker = `PLAYLIST_SERVER_${code}_${workspace.key.toUpperCase()}`
  const manifest = await fs.readFile(new URL('package.json', directory), 'utf8')
  expect(JSON.parse(manifest).devDependencies.vite).toBe('8.3.6')
  expect(JSON.parse(manifest).scripts.dev).toBe('vite')
  const html = (await fs.readFile(new URL('index.html', directory), 'utf8')).replace('__MARKER__', marker)
  const files = [{ path: 'package.json', content: manifest }, { path: 'index.html', content: html }]
  await ownedPath(app, workspace.rootDir)
  const copied = await copyViteFixtureDependencies(app.profileRoot, workspace.rootDir)
  expect(copied.version).toBe('8.3.6'); expect(copied.fileCount).toBeGreaterThan(0)
  for (const file of files) {
    await ownedPath(app, path.join(workspace.rootDir, file.path))
    await api(app, `${route(workspace)}/files`, 'PUT', { ...file, expectedPreviousContentSha256: 'absent' })
    await expectFile(app, workspace, file.path, file.content)
  }
  const prepared = (await api(app, previewRoute)).session
  expect(prepared.status, 'Pregătirea copiază numai fișiere; nu pornește serverul în locul agentului.').toBe('idle')
  expect(prepared.pid).toBeNull()
  await openConversation(app, workspace)
  await selectHarness(app, harness); await selectPermission(app, harness, 'full')
  const firstReply = `READY_${code}`
  const firstPrompt = `The existing test project already has package.json, index.html containing ${marker}, and complete local Vite 8.3.6 dependencies. Its dev script is exactly vite. Start this project using the application's managed project Preview workflow. Let the Preview manager allocate both ports; never use port 3000. Do not install, edit, scaffold, or start an unmanaged shell server. Keep the managed server running after your turn completes. Reply exactly ${firstReply} only when it responds.`
  const firstRunId = await send(app, workspace, firstPrompt)
  await finish(app, firstRunId, harness)
  await expect(app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).last()).toHaveText(firstReply)
  const session = (await api(app, previewRoute)).session
  expect(session.runtimeKind).toBe('vite')
  const identity = managedServerIdentity(session, workspace.id)
  expect(identity.launchId).toEqual(expect.any(String))
  expect(identity.launchId!.length).toBeGreaterThan(0)
  return { workspace, harness, marker, identity, files, firstPrompt, firstReply, firstRunId }
}
