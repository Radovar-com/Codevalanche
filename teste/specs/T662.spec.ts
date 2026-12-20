import { test, expect } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T662 @P2 @f:local.detectare-server — Adresa fără /v1 și cu / la final întreabă tot /v1/models', async ({ app }) => {
  const server = await fakeServer({ kind: 'models', data: [model('unu')] })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/`)
    await expectLocalIds(app, 'lmstudio', ['unu'])
    expect(server.requests.map(r => r.url)).toContain('/v1/models')
    expect(server.requests.some(r => r.url.includes('//'))).toBe(false)
  } finally { await server.close() }
})
