import { test } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T663 @P2 @f:local.detectare-server — Rânduri fără id, cu id gol sau „local-auto” nu apar ca modele', async ({ app }) => {
  const server = await fakeServer({ kind: 'models', data: [model('bun'), { object: 'model' }, model('   '), model('local-auto'), { id: 42 }, 'text', null] })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ['bun'])
  } finally { await server.close() }
})
