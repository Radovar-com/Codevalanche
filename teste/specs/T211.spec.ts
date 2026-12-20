import { test, expect } from '../fixtures/installed'
import { api, ids } from '../lib/user-journeys'
import { newHub } from './areas/i'

test('T211 @P2 — New project respinge local numele ASCII de 121 caractere', async ({ app }) => {
  const before = (await api(app, '/api/codevalanche/workspaces')).workspaces.map((row: any) => row.id).sort()
  let posts = 0
  app.page.on('request', request => { if (new URL(request.url()).pathname === '/api/codevalanche/workspaces' && request.method() === 'POST') posts++ })
  const dialog = await newHub(app, 'x'.repeat(121))
  await expect(dialog.getByTestId(ids.projectName)).toHaveAttribute('aria-invalid', 'true')
  await dialog.getByTestId(ids.projectCreate).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('alert')).toContainText(/120/u)
  expect(posts).toBe(0)
  expect((await api(app, '/api/codevalanche/workspaces')).workspaces.map((row: any) => row.id).sort()).toEqual(before)
})
