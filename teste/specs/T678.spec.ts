import { test, expect } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, models, useLocal } from './areas/z-local'

test('T678 @P3 @f:local.detectare-server — Un server cu 500 de modele: toate apar, lista răspunde repede', async ({ app }) => {
  const ids = Array.from({ length: 500 }, (_, i) => `model-${String(i).padStart(3, '0')}`)
  const server = await fakeServer({ kind: 'models', data: ids.map(id => model(id)) })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ids, 45_000)
    const started = Date.now(); await models(app)
    expect(Date.now() - started).toBeLessThan(8_000)
  } finally { await server.close() }
})
