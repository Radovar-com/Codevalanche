import { test, expect } from '../fixtures/installed'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ownedPath } from '../lib/user-journeys'
import { expectOk, memoryFile, mission, saveMemory, sha } from './areas/z-misiuni'

test('T688 @P2 @f:misiuni.memorie-limite @f:misiuni.memorie — Nume valide la limită (Unicode, puncte, 120 de caractere) se salvează exact pe disc', async ({ app }) => {
  const w = await mission(app, 'T688')
  for (const name of ['Ünïcode-1_x.md', 'v1.2.md', 'decizii-ăîșț.md', `${'a'.repeat(120)}.md`]) {
    const content = `Conținut pentru ${name}\nRând 2 🙂\n`
    expectOk(await saveMemory(app, w, name, content), `salvare ${name}`)
    const read = await memoryFile(app, w, name)
    expect(read.data?.view?.content).toBe(content)
    expect(read.data?.view?.version).toBe(sha(content))
    expect(await fs.readFile(await ownedPath(app, path.join(w.rootDir, 'docs/project-memory', name)), 'utf8')).toBe(content)
  }
})
