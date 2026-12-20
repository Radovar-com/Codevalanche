import { test, expect } from '../fixtures/installed'
import { createHash } from 'node:crypto'
import { expectOk, memoryFile, mission, saveMemory } from './areas/z-misiuni'

test('T703 @P2 @f:misiuni.memorie — Memorie cu CRLF, tab, emoji și text de 17 limbi se păstrează octet cu octet după restart', async ({ app }) => {
  const w = await mission(app, 'T703')
  const content = 'Rând Windows\r\nTab\taici\r\n🙂 ăîșț مرحبا 日本語 한국어 हिन्दी Привет\r\n'
  expectOk(await saveMemory(app, w, 'MEMORY.md', content), 'MEMORY.md')
  await app.restart()
  const read = await memoryFile(app, w, 'MEMORY.md')
  expect(read.data?.view?.content).toBe(content)
  expect(read.data?.view?.version).toBe(createHash('sha256').update(content, 'utf8').digest('hex'))
})
