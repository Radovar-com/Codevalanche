import { test, expect } from '../fixtures/installed'
import { expectCode, expectOk, memoryFile, mission, saveMemory, sha } from './areas/z-misiuni'

test('T691 @P2 @f:misiuni.memorie-limite — Versiune lipsă, inventată sau cu litere mari e refuzată; conținutul rămâne', async ({ app }) => {
  const w = await mission(app, 'T691')
  expectOk(await saveMemory(app, w, 'note.md', 'original\n'), 'prima salvare')
  for (const version of ['nope', '', sha('original\n').toUpperCase(), 'absent']) {
    const r = await saveMemory(app, w, 'note.md', 'suprascris\n', version)
    expect(r.data?.ok, `versiunea „${version}” nu poate suprascrie`).not.toBe(true)
    expect([400, 409]).toContain(r.status)
  }
  await expectCode(await saveMemory(app, w, 'nou.md', 'x', 'nope'), 'projects_memory_version_required', 'fișier nou cu versiune inventată')
  expect((await memoryFile(app, w, 'note.md')).data?.view?.content).toBe('original\n')
})
