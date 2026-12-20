import { test, expect } from '../fixtures/installed'
import { expectLocalIds, fakeServer, localModels, model, useLocal } from './areas/z-local'
import { expectNoRawText } from './areas/z-comun'
import { openSection } from './areas/z-setari'

test('T664 @P2 @f:local.detectare-server @f:ui.fara-coduri-brute — Nume cu diacritice și scrieri diferite se păstrează exact; fără nume, se folosește id-ul', async ({ app }) => {
  const server = await fakeServer({ kind: 'models', data: [model('ro-model', 'Modelul ăîșț ĂÎȘȚ'), model('jp-model', '日本語モデル'), model('fara-nume')] })
  try {
    await useLocal(app, 'lmstudio', `${server.base}/v1`)
    await expectLocalIds(app, 'lmstudio', ['ro-model', 'jp-model', 'fara-nume'])
    const labels = Object.fromEntries((await localModels(app, 'lmstudio')).map(r => [r.rawId ?? r.id, r.label]))
    expect(labels['ro-model'] ?? labels['lmstudio:ro-model']).toBe('Modelul ăîșț ĂÎȘȚ')
    expect(labels['jp-model'] ?? labels['lmstudio:jp-model']).toBe('日本語モデル')
    expect(labels['fara-nume'] ?? labels['lmstudio:fara-nume']).toBe('fara-nume')
    await expectNoRawText(await openSection(app, 'providers'), 'AI-urile tale cu LM Studio fals')
  } finally { await server.close() }
})
