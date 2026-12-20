import { test } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T671 @P2 @f:local.openai-compatibil @f:local.detectare-server — Două servere locale în același timp: modelele nu se amestecă', async ({ app }) => {
  const a = await fakeServer({ kind: 'models', data: [model('doar-lmstudio'), model('comun')] })
  const b = await fakeServer({ kind: 'models', data: [model('doar-openai'), model('comun')] })
  try {
    await useLocal(app, 'lmstudio', `${a.base}/v1`)
    await useLocal(app, 'openai-compatible-local', `${b.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ['doar-lmstudio', 'comun'])
    await expectLocalIds(app, 'openai-compatible-local', ['doar-openai', 'comun'])
  } finally { await a.close(); await b.close() }
})
