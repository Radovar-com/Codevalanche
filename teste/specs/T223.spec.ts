import { test, expect } from '../fixtures/installed'
import { api, ids, ownedPath } from '../lib/user-journeys'
import { randomUUID } from 'node:crypto'
import { newHub, denyStorage, restoreStorage } from './areas/i'

test('T223 @P2 — Obiectivul rămâne în New project când scrierea draftului este refuzată', async ({ app }) => {
  test.setTimeout(120_000)
  const name = `Playlist T223 ${randomUUID().slice(0, 8)}`
  const goal = '  PLAYLIST_T223_GOAL_șț\nTextul trebuie păstrat exact.\n'
  const dialog = await newHub(app, name)
  await dialog.getByTestId('new-hub-goal').fill(goal)
  await denyStorage(app, 'codevalanche-studio:composer-draft:v2:')
  let hits = 0
  try {
    await dialog.getByTestId(ids.projectCreate).click()
    await expect(dialog.getByRole('alert')).toContainText(/goal|obiectiv/iu, { timeout: 45_000 })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('new-hub-goal')).toHaveValue(goal)
    const rows = (await api(app, '/api/codevalanche/workspaces')).workspaces.filter((row: any) => row.name === name)
    expect(rows).toHaveLength(1)
    await ownedPath(app, rows[0].rootDir)
    const conversations = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(rows[0].id)}/conversations`)).conversations
    expect(conversations.filter((row: any) => row.coordinatorIntent)).toHaveLength(1)
  } finally { hits = await restoreStorage(app) }
  expect(hits, 'Refuzul de stocare trebuie declanșat pe traseul real al obiectivului.').toBeGreaterThan(0)
})
