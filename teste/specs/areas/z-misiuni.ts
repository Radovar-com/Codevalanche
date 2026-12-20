// Zona Z — Misiuni: nume, memorie, instrucțiuni, setări, izolare. Completează T121–T126 și nu dublează T401–T460 (agenți).
import { expect, type TestInfo } from '@playwright/test'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { api, ids, ownedPath, type BaselineProject, type JourneyApp } from '../../lib/user-journeys'
import { mission, missionRoute } from './e'
import { newHub } from './i'
import { call, codeOf, evidence } from './z-comun'

export { mission }
export const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
export const MEMORY_ROOT = 'docs/project-memory'

export async function workspaces(app: JourneyApp) {
  return (await api(app, '/api/codevalanche/workspaces')).workspaces as { id: string; name: string; rootDir: string }[]
}

/** Încearcă un nume în formularul Misiuni › Nou. Întoarce „creat” sau „refuzat” și proiectele noi. */
export async function tryName(app: JourneyApp, info: TestInfo, name: string) {
  const before = new Set((await workspaces(app)).map(w => w.id))
  const dialog = await newHub(app, name)
  const create = app.page.getByTestId(ids.projectCreate)
  let outcome: 'creat' | 'refuzat'
  if (await create.isDisabled()) outcome = 'refuzat'
  else {
    await create.click()
    const closed = await expect(dialog).toHaveCount(0, { timeout: 20_000 }).then(() => true, () => false)
    outcome = closed ? 'creat' : 'refuzat'
  }
  const added = (await workspaces(app)).filter(w => !before.has(w.id))
  await evidence(info, `nume-${name.slice(0, 40)}`, { name, outcome, added: added.map(w => ({ id: w.id, name: w.name, folder: path.basename(w.rootDir) })) })
  if (outcome === 'refuzat') {
    expect(added, 'Un nume refuzat nu are voie să creeze proiect.').toHaveLength(0)
    if (await dialog.count()) await expect(dialog.getByTestId(ids.projectName)).toHaveValue(name)
  } else expect(added, 'Un nume acceptat creează exact un proiect.').toHaveLength(1)
  return { outcome, added }
}

/** Numele de folder trebuie să fie valid pe Windows, oricare ar fi numele afișat. */
export function expectSafeFolder(rootDir: string) {
  const base = path.win32.basename(rootDir)
  expect(base.length).toBeGreaterThan(0)
  expect(base).not.toMatch(/[<>:"/\\|?*\u0000-\u001f]/u)
  expect(base).not.toMatch(/[. ]$/u)
  expect(base.split('.')[0].toUpperCase()).not.toMatch(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u)
}

export async function memoryView(app: JourneyApp, w: BaselineProject) {
  return (await api(app, `${missionRoute(w)}?${new URLSearchParams({ view: 'memory', conversationId: w.conversationId })}`)).view
}
export async function memoryFile(app: JourneyApp, w: BaselineProject, name: string) {
  const r = await call(app, `${missionRoute(w)}?${new URLSearchParams({ view: 'memory_file', conversationId: w.conversationId, name })}`)
  return r
}
export async function command(app: JourneyApp, w: BaselineProject, body: Record<string, unknown>) {
  return call(app, missionRoute(w), 'POST', { conversationId: w.conversationId, ...body })
}
export async function saveMemory(app: JourneyApp, w: BaselineProject, name: string, content: string, expectedVersion = 'absent') {
  return command(app, w, { action: 'memory_file', name, content, expectedVersion })
}
export function expectOk(r: { status: number; data: any }, what: string) {
  expect(r.status, `${what}: ${codeOf(r.data)}`).toBe(200)
  expect(r.data?.ok, what).toBe(true)
}
export function expectCode(r: { status: number; data: any }, code: string | RegExp, what: string) {
  expect([400, 409, 413, 422], `${what}: stare ${r.status}`).toContain(r.status)
  expect(r.data?.ok).not.toBe(true)
  if (typeof code === 'string') expect(codeOf(r.data), what).toBe(code)
  else expect(codeOf(r.data), what).toMatch(code)
}

/** Lista fișierelor fizice din folderul de memorie, ca să dovedim că refuzul nu a scris nimic. */
export async function memoryDisk(app: JourneyApp, w: BaselineProject) {
  const dir = await ownedPath(app, path.join(w.rootDir, MEMORY_ROOT))
  try { return (await fs.readdir(dir)).sort() } catch { return [] }
}
/** Tot ce există în proiect (2 niveluri), ca să prindem un fișier scris în afara folderului de memorie. */
export async function projectTree(app: JourneyApp, w: BaselineProject) {
  const root = await ownedPath(app, w.rootDir)
  const out: string[] = []
  const walk = async (dir: string, depth: number) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const rel = path.relative(root, path.join(dir, entry.name))
      out.push(rel)
      if (entry.isDirectory() && depth < 3 && !['node_modules', '.git'].includes(entry.name)) await walk(path.join(dir, entry.name), depth + 1)
    }
  }
  await walk(root, 0)
  return out.sort()
}

/** Starea proiectului coordonator; null când misiunea nu are încă proiect configurat. */
export async function projectState(app: JourneyApp, w: BaselineProject) {
  const r = await call(app, missionRoute(w))
  expect(r.status).toBe(200)
  return (r.data?.state?.project ?? null) as null | { settings?: any; settingsRevision?: number; autonomy?: any; autonomyRevision?: number; dataPolicyRevision?: number; lifecycle?: string }
}
export function settingsRevisionOf(p: any): number {
  return Number(p?.settings?.revision ?? p?.settingsRevision ?? 0)
}
