import { test, expect } from '../fixtures/installed'
import { command, expectOk, memoryDisk, memoryFile, mission, saveMemory, sha } from './areas/z-misiuni'

test('T692 @P2 @f:misiuni.memorie @f:misiuni.memorie-limite @f:pornire.restart-persistenta — Ștergere cu versiune greșită refuzată; cu cea corectă rămâne ștearsă după restart', async ({ app }) => {
  const w = await mission(app, 'T692')
  expectOk(await saveMemory(app, w, 'temporar.md', 'de șters\n'), 'salvare')
  const wrong = await command(app, w, { action: 'memory_delete', name: 'temporar.md', expectedVersion: sha('altceva') })
  expect(wrong.data?.ok).not.toBe(true)
  expect(await memoryDisk(app, w)).toContain('temporar.md')
  expectOk(await command(app, w, { action: 'memory_delete', name: 'temporar.md', expectedVersion: sha('de șters\n') }), 'ștergere corectă')
  expect(await memoryDisk(app, w)).not.toContain('temporar.md')
  await app.restart()
  expect(await memoryDisk(app, w)).not.toContain('temporar.md')
  const read = await memoryFile(app, w, 'temporar.md')
  expect(read.data?.view ?? null).toBeNull()
})
