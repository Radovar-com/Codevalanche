import { test } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T677 @P2 @f:local.lmstudio-config @f:local.detectare-server — Schimbi portul: apar modelele noului server și dispar toate ale celui vechi', async ({ app }) => {
  const a = await fakeServer({ kind: 'models', data: [model('vechi-1'), model('vechi-2')] })
  const b = await fakeServer({ kind: 'models', data: [model('nou-1')] })
  try {
    await useLocal(app, 'lmstudio', `${a.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ['vechi-1', 'vechi-2'])
    await useLocal(app, 'lmstudio', `${b.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ['nou-1'])
  } finally { await a.close(); await b.close() }
})
