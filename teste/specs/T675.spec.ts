import { test } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T675 @P2 @f:local.lmstudio-config @f:pornire.restart-persistenta — Serverul local configurat e găsit din nou după restart, fără nicio setare refăcută', async ({ app }) => {
  const server = await fakeServer({ kind: 'models', data: [model('dupa-restart')] })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ['dupa-restart'])
    await app.restart()
    await expectLocalIds(app, 'lmstudio', ['dupa-restart'], 45_000)
  } finally { await server.close() }
})
