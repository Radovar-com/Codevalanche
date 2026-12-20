import { test } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T672 @P3 @f:local.lmstudio-config — Adresa cu „localhost” în loc de 127.0.0.1 funcționează', async ({ app }) => {
  const server = await fakeServer({ kind: 'models', data: [model('pe-localhost')] })
  try {
    await useLocal(app, 'lmstudio', `http://localhost:${server.port}/v1`)
    await expectLocalIds(app, 'lmstudio', ['pe-localhost'])
  } finally { await server.close() }
})
