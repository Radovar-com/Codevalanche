import { test, expect } from '../fixtures/installed'
import { randomUUID } from 'node:crypto'
import { api, composerInput, ownedPath } from '../lib/user-journeys'
import { newHub, created } from './areas/i'

test('T220 @P2 — Create deschide Coordinator fără CV-UI-002 și păstrează un singur proiect', async ({ app }) => {
  const name = `Playlist T220 ${randomUUID().slice(0, 8)}`
  await newHub(app, name)
  const w = await created(app, name)
  await ownedPath(app, w.rootDir)
  await expect(composerInput(app)).toBeEnabled()
  await expect(app.page.getByText(/CV-UI-002/u)).toHaveCount(0)
  const conversations = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/conversations`)).conversations
  expect(conversations.length).toBeGreaterThan(0)
  expect(conversations.filter((row: any) => row.coordinatorIntent)).toHaveLength(1)
  await app.restart()
  const found = (await api(app, '/api/codevalanche/workspaces')).workspaces.filter((row: any) => row.name === name)
  expect(found.map((row: any) => row.id)).toEqual([w.id])
  expect((await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/conversations`)).conversations.map((row: any) => row.id).sort()).toEqual(conversations.map((row: any) => row.id).sort())
})
