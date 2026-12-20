import { test, expect } from '../fixtures/installed'
import { expectSafeFolder, tryName } from './areas/z-misiuni'
import { ownedPath } from '../lib/user-journeys'
import fs from 'node:fs/promises'

test('T684 @P2 @f:misiuni.validare-nume @f:proiecte.validare-nume — Nume rezervate în Windows (CON, NUL, COM1, LPT9): misiunea se creează, folderul are nume sigur', async ({ app }, info) => {
  for (const name of ['CON', 'nul', 'COM1', 'LPT9.txt']) {
    const result = await tryName(app, info, name)
    expect(result.outcome, `„${name}” poate fi nume afișat; doar folderul trebuie protejat.`).toBe('creat')
    expect(result.added[0].name).toBe(name)
    expectSafeFolder(result.added[0].rootDir)
    expect((await fs.stat(await ownedPath(app, result.added[0].rootDir))).isDirectory()).toBe(true)
  }
})
