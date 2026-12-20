import { expect, test } from '../../fixtures/installed'
import fs from 'node:fs/promises'
import path from 'node:path'
import net from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { api, expectFile, finish, freshConversation, ids, openConversation, ownedPath, selectHarness, selectPermission, send, type BaselineProject, type Harness, type JourneyApp } from '../../lib/user-journeys'
import { copyViteFixtureDependencies } from '../../lib/server-fixture'
import { assertSameManagedServer, managedServerIdentity } from '../../lib/managed-server-identity'
import { expectManagedPreview } from '../../lib/preview-display'

const execute = promisify(execFile)
type Identity = ReturnType<typeof managedServerIdentity>
export type Server = { workspace: BaselineProject; harness: Harness; marker: string; identity: Identity; files: { path: string; content: string }[] }
type ProcessIdentity = { pid: number; parentPid: number; createdAt: string; command: string }

/** CLI authentication and the frozen Vite cache are verified by the shared installed fixture. */
export function previewPrerequisites() {
  test.skip(process.platform !== 'win32',
    'Lipsește precondiția reală Windows pentru aplicația instalată și dovezile CIM; skip nu înseamnă PASS.')
}

export const previewRoute = (workspace: Pick<BaselineProject, 'id'>) => `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/preview`

async function prepare(app: JourneyApp, workspace: BaselineProject, code: string) {
  expect(code).toMatch(/^T15[0-6]$|^T14[1-9]$/u)
  const before = await api(app, previewRoute(workspace))
  expect(before.session.workspaceId).toBe(workspace.id)
  expect(before.session.status).toBe('idle')
  const directory = new URL('../../date/vite-server/', import.meta.url)
  const marker = `PLAYLIST_SERVER_${code}_${workspace.key.toUpperCase()}`
  const manifest = await fs.readFile(new URL('package.json', directory), 'utf8')
  const html = (await fs.readFile(new URL('index.html', directory), 'utf8')).replace('__MARKER__', marker)
  expect(JSON.parse(manifest).devDependencies.vite).toBe('8.3.6')
  expect(JSON.parse(manifest).scripts.dev).toBe('vite')
  await ownedPath(app, workspace.rootDir)
  const copied = await copyViteFixtureDependencies(app.profileRoot, workspace.rootDir)
  expect(copied.version).toBe('8.3.6')
  expect(copied.fileCount).toBeGreaterThan(0)
  const files = [{ path: 'package.json', content: manifest }, { path: 'index.html', content: html }]
  for (const file of files) {
    await ownedPath(app, path.join(workspace.rootDir, file.path))
    await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/files`, 'PUT', { ...file, expectedPreviousContentSha256: 'absent' })
    await expectFile(app, workspace, file.path, file.content)
  }
  const after = await api(app, previewRoute(workspace))
  expect(after.session.status, 'Pregătirea fișierelor nu poate porni serverul în locul agentului.').toBe('idle')
  expect(after.session.pid).toBeNull()
  return { marker, files }
}

export async function runMessage(app: JourneyApp, server: Pick<Server, 'workspace'>, harness: Harness, prompt: string) {
  await selectHarness(app, harness)
  await selectPermission(app, harness, 'full')
  const runId = await send(app, server.workspace, prompt)
  await finish(app, runId, harness)
  return runId
}

export async function startServer(app: JourneyApp, harness: Harness, code: string): Promise<Server> {
  const workspace = await freshConversation(app, harness, code)
  const fixture = await prepare(app, workspace, code)
  await openConversation(app, workspace)
  await runMessage(app, { workspace }, harness,
    `The existing test project already has package.json, index.html containing ${fixture.marker}, and complete local Vite 8.3.6 dependencies. Its dev script is exactly vite. Start this project using the application's managed project Preview workflow. Let the Preview manager allocate both ports; never use port 3000. Do not install, edit, scaffold, or start an unmanaged shell server. Keep the managed server running after your turn completes and reply briefly only when it responds.`)
  const session = (await api(app, previewRoute(workspace))).session
  const identity = managedServerIdentity(session, workspace.id)
  expect(session.runtimeKind).toBe('vite')
  expect(identity.launchId, 'Runtime-ul Rust citit publică identitatea reală a lansării.').toEqual(expect.any(String))
  expect(identity.launchId!.length).toBeGreaterThan(0)
  const server = { workspace, harness, ...fixture, identity }
  await expectLive(app, server)
  await unchangedFiles(app, server)
  return server
}

export async function unchangedFiles(app: JourneyApp, server: Server) {
  for (const file of server.files) await expectFile(app, server.workspace, file.path, file.content)
}

export async function expectLive(app: JourneyApp, server: Server, render = true) {
  assertSameManagedServer(server.identity, managedServerIdentity((await api(app, previewRoute(server.workspace))).session, server.workspace.id))
  const reply = await app.page.request.get(server.identity.url, { timeout: 5_000 })
  expect(reply.ok()).toBe(true)
  expect(await reply.text()).toContain(server.marker)
  if (render) await expectManagedPreview(app.page, server.identity.url, server.marker)
}

export async function stopServer(app: JourneyApp, server: Server) {
  const stopped = await api(app, previewRoute(server.workspace), 'POST', { action: 'stop' })
  expect(stopped.workspaceId).toBe(server.workspace.id)
  expect(stopped.session.workspaceId).toBe(server.workspace.id)
  expect(stopped.session.status).toBe('stopped')
  for (const field of ['pid', 'url', 'port']) expect(stopped.session[field]).toBeNull()
}

export const browserTab = (app: JourneyApp, server: Server) => app.page.getByTestId('codevalanche-browser-tab').filter({
  has: app.page.locator(`button[data-native-tab-id][title=${JSON.stringify(server.identity.url)}]`),
})

export async function openProject(app: JourneyApp, workspace: Pick<BaselineProject, 'id' | 'name'>) {
  await app.page.getByTestId('project-tab-home').click()
  const board = app.page.getByTestId('board-projects')
  await expect(board).toBeVisible()
  await board.getByRole('button', { name: workspace.name, exact: true }).click()
  await expect(app.page.getByTestId('sidebar-project-focus')).toHaveAttribute('data-workspace-id', workspace.id)
}

export const projectTab = (app: JourneyApp, workspace: Pick<BaselineProject, 'name'>) => app.page.getByTestId('project-tab').filter({ has: app.page.getByText(workspace.name, { exact: true }) })

/** Read-only OS evidence. No stop/kill, no command built from project paths or PIDs. */
export async function processes(): Promise<ProcessIdentity[]> {
  const script = "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process | Where-Object { $null -ne $_.CreationDate } | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; parentPid=[int]$_.ParentProcessId; createdAt=$_.CreationDate.ToUniversalTime().ToString('o'); command=[string]$_.CommandLine } }) | ConvertTo-Json -Compress"
  const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
  const rows = JSON.parse(stdout.replace(/^\uFEFF/u, ''))
  expect(Array.isArray(rows)).toBe(true)
  for (const row of rows) {
    expect(Number.isInteger(row.pid)).toBe(true)
    expect(Number.isFinite(Date.parse(row.createdAt))).toBe(true)
  }
  return rows
}

export async function captureTree(server: Server) {
  const rows = await processes()
  const parent = rows.find(row => row.pid === server.identity.pid)
  expect(parent, 'PID-ul gestionat trebuie să existe înaintea opririi.').toBeDefined()
  const normalize = (value: string) => value.replaceAll('\\', '/').toLowerCase()
  expect(normalize(parent!.command)).toContain(normalize(server.workspace.rootDir))
  expect(parent!.command).toMatch(/vite(?:[\\/]bin[\\/]vite\.js|\.js)/iu)
  const selected = new Map<number, ProcessIdentity>([[parent!.pid, parent!]])
  let previous = 0
  while (selected.size !== previous) {
    previous = selected.size
    for (const row of rows) if (selected.has(row.parentPid) && !selected.has(row.pid)
      && Date.parse(row.createdAt) >= Date.parse(selected.get(row.parentPid)!.createdAt)) selected.set(row.pid, row)
  }
  return [...selected.values()]
}

export async function expectTreeGone(tree: ProcessIdentity[], requireDescendant = false) {
  expect(tree.length).toBeGreaterThan(requireDescendant ? 1 : 0)
  await expect.poll(async () => {
    const current = await processes()
    return tree.filter(before => current.some(after => before.pid === after.pid && before.createdAt === after.createdAt)).map(row => row.pid)
  }, { timeout: 30_000, intervals: [250, 500, 1000], message: 'PID-ul gestionat și fiecare descendent capturat trebuie închise; reutilizarea unui PID nu este continuitate.' }).toEqual([])
}

export async function expectPortClosed(url: string) {
  const address = new URL(url)
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(address.hostname)
  expect(address.port).not.toBe('3000')
  await expect.poll(() => new Promise<boolean>((resolve, reject) => {
    const socket = net.createConnection({ host: address.hostname === '[::1]' ? '::1' : address.hostname, port: Number(address.port) })
    socket.setTimeout(1500)
    socket.once('connect', () => { socket.destroy(); resolve(false) })
    socket.once('timeout', () => { socket.destroy(); resolve(false) })
    socket.once('error', error => {
      socket.destroy()
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve(true)
      else reject(error)
    })
  }), { timeout: 15_000, intervals: [250, 500] }).toBe(true)
}

export async function expectStopped(app: JourneyApp, server: Server) {
  const session = (await api(app, previewRoute(server.workspace))).session
  expect(session.workspaceId).toBe(server.workspace.id)
  expect(session.status).toBe('stopped')
  for (const field of ['pid', 'url', 'port']) expect(session[field]).toBeNull()
  await expectPortClosed(server.identity.url)
}

export async function localServer(app: JourneyApp, server: Server) {
  const result = await api(app, `/api/codevalanche-desktop/local-servers?${new URLSearchParams({ workspaceId: server.workspace.id })}`)
  expect(Array.isArray(result.servers)).toBe(true)
  const rows = result.servers.filter((row: { pid: number }) => row.pid === server.identity.pid)
  expect(rows, 'Inventarul trebuie să atribuie un singur rând procesului Vite gestionat.').toHaveLength(1)
  expect(rows[0].ports.length).toBeGreaterThan(0)
  for (const port of rows[0].ports) {
    expect(Number.isInteger(port)).toBe(true)
    expect(port).toBeGreaterThan(0)
    expect(port).not.toBe(3000)
    expect(port, 'Portul proxy aparține aplicației, nu procesului Vite.').not.toBe(server.identity.port)
  }
  return rows[0] as { pid: number; ports: number[]; addresses: { host: string; port: number; url?: string | null }[] }
}

export { ids }
