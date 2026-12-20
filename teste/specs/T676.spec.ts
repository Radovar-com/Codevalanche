import { test, expect } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T676 @P2 @f:local.lmstudio-config — LM Studio oprit din setări: modelele lui dispar, iar la repornire revin', async ({ app }) => {
  const server = await fakeServer({ kind: 'models', data: [model('comutat')] })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ['comutat'])
    await useLocal(app, 'lmstudio', null, false)
    await expectLocalIds(app, 'lmstudio', [])
    const asked = server.requests.length
    await useLocal(app, 'lmstudio', null, true)
    await expectLocalIds(app, 'lmstudio', ['comutat'])
    expect(server.requests.length).toBeGreaterThan(asked)
  } finally { await server.close() }
})
