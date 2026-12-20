import { test } from '../fixtures/installed'
import { expectDegraded, expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T668 @P2 @f:local.server-defect @f:local.detectare-server — Serverul se oprește, apoi pornește iar pe același port: modelele revin fără restartul aplicației', async ({ app }, info) => {
  const first = await fakeServer({ kind: 'models', data: [model('revine')] })
  const port = first.port
  await useLocal(app, 'lmstudio', `${first.base}/v1`)
  await expectLocalIds(app, 'lmstudio', ['revine'])
  await first.close()
  await expectDegraded(app, info, 'lmstudio', 'oprit')
  const second = await fakeServer({ kind: 'models', data: [model('revine')] }, port)
  try { await expectLocalIds(app, 'lmstudio', ['revine'], 45_000) } finally { await second.close() }
})
