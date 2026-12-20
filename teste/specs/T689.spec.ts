import { test, expect } from '../fixtures/installed'
import { expectCode, memoryDisk, mission, saveMemory } from './areas/z-misiuni'

test('T689 @P2 @f:misiuni.memorie-limite — Memorie cu caracter NUL (fișier binar) e refuzată, nimic scris', async ({ app }) => {
  const w = await mission(app, 'T689')
  const before = await memoryDisk(app, w)
  await expectCode(await saveMemory(app, w, 'binar.md', 'a\u0000b'), 'projects_memory_text_required', 'NUL în memorie')
  expect(await memoryDisk(app, w)).toEqual(before)
})
