import { test, expect } from '../fixtures/installed'
import { evidence } from './areas/z-comun'
import { expectLocalIds, fakeServer, localModels, model, useLocal } from './areas/z-local'

test('T661 @P2 @f:local.detectare-server @f:local.lmstudio-config — LM Studio pe /v1: modelele serverului apar sortate, cu id-ul furnizorului', async ({ app }, info) => {
  const server = await fakeServer({ kind: 'models', data: [model('zeta-7b', 'Zeta 7B'), model('alpha-3b', 'Alpha 3B'), model('mid-5b', 'Mid 5B')] })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ['alpha-3b', 'mid-5b', 'zeta-7b'])
    const rows = await localModels(app, 'lmstudio')
    expect(rows.map(r => r.label)).toEqual(['Alpha 3B', 'Mid 5B', 'Zeta 7B'])
    expect(rows.every(r => r.requiresApiKey === false)).toBe(true)
    const paths = server.requests.map(r => r.url)
    await evidence(info, 'cereri', server.requests)
    expect(paths).toContain('/v1/models')
    expect(server.requests.every(r => r.authorization === ''), 'Serverul local nu primește nicio cheie.').toBe(true)
  } finally { await server.close() }
})
