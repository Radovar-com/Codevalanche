import { test, expect } from '../fixtures/installed'
import { api, seedBaseline } from '../lib/user-journeys'

test('T217 @P2 — 50 de citiri native concurente nu devin native_busy și păstrează proiectele', async ({ app }) => {
  const baseline = await seedBaseline(app)
  const expected = baseline.projects.map(row => row.id).sort()
  const observed = await app.page.evaluate(async () => Promise.all(Array.from({ length: 50 }, async () => {
    const response = await fetch('/api/codevalanche/workspaces', { credentials: 'same-origin', cache: 'no-store' })
    const answer = await response.json()
    return { status: response.status, ok: answer.ok, ids: Array.isArray(answer.workspaces) ? answer.workspaces.map((row: any) => row.id).sort() : [] }
  })))
  expect(observed).toHaveLength(50)
  for (const row of observed) {
    expect(row.status).toBe(200); expect(row.ok).toBe(true)
    for (const id of expected) expect(row.ids).toContain(id)
  }
  for (const w of baseline.projects) expect((await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/files?path=${w.markerPath}`)).content).toBe(`PLAYLIST_${w.key.toUpperCase()}\n`)
})
