import { test, expect } from '../fixtures/installed'
import { expectCode, expectOk, memoryDisk, memoryFile, mission, saveMemory } from './areas/z-misiuni'

test('T690 @P2 @f:misiuni.memorie-limite — Exact 256 KiB se salvează; un octet în plus e refuzat (și cu diacritice)', async ({ app }) => {
  const w = await mission(app, 'T690')
  const exact = 'a'.repeat(262_144)
  expectOk(await saveMemory(app, w, 'mare.md', exact), '256 KiB exact')
  expect((await memoryFile(app, w, 'mare.md')).data?.view?.sizeBytes).toBe(262_144)
  const before = await memoryDisk(app, w)
  await expectCode(await saveMemory(app, w, 'prea-mare.md', exact + 'b'), 'projects_memory_file_too_large', '256 KiB + 1')
  // 131.073 × „ș” = 262.146 octeți UTF-8: limita e în octeți, nu în caractere.
  await expectCode(await saveMemory(app, w, 'prea-mare-ro.md', 'ș'.repeat(131_073)), 'projects_memory_file_too_large', 'diacritice peste limită')
  expect(await memoryDisk(app, w)).toEqual(before)
})
