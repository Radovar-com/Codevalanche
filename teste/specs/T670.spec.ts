import { test, expect } from '../fixtures/installed'
import { expectLocalIds, fakeServer, model, useLocal } from './areas/z-local'

test('T670 @P2 @f:local.openai-compatibil @f:local.detectare-server — Serverul compatibil OpenAI local e detectat la fel ca LM Studio', async ({ app }) => {
  const server = await fakeServer({ kind: 'models', data: [model('qwen-coder', 'Qwen Coder'), model('llama-x')] })
  try {
    await useLocal(app, 'openai-compatible-local', `${server.base}/v1`)
    await expectLocalIds(app, 'openai-compatible-local', ['qwen-coder', 'llama-x'])
    expect(server.requests.map(r => r.url)).toContain('/v1/models')
  } finally { await server.close() }
})
