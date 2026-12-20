import { test, expect } from '../fixtures/installed'
import { evidence } from './areas/z-comun'
import { expectCode, memoryDisk, mission, projectTree, saveMemory } from './areas/z-misiuni'

test('T687 @P2 @f:misiuni.memorie-limite — Nume de fișier de memorie periculoase sau greșite sunt refuzate și nu scriu nimic nicăieri', async ({ app }, info) => {
  const w = await mission(app, 'T687')
  const treeBefore = await projectTree(app, w)
  const memoryBefore = await memoryDisk(app, w)
  const bad = ['../iesire.md', 'a/b.md', '..\\iesire.md', 'a.txt', '.md', '.ascuns.md', '-x.md', 'a b.md', 'memory.md', 'Memory.md', 'C:\\x.md', 'CON', 'x.md\u0000.txt', `${'a'.repeat(121)}.md`]
  for (const name of bad) await expectCode(await saveMemory(app, w, name, 'nu trebuie scris'), 'projects_memory_name_invalid', `nume „${name}”`)
  expect(await memoryDisk(app, w)).toEqual(memoryBefore)
  expect(await projectTree(app, w), 'Niciun fișier nou în proiect după refuzuri.').toEqual(treeBefore)
  await evidence(info, 'nume-refuzate', bad)
})
