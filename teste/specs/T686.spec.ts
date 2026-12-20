import { test, expect } from '../fixtures/installed'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ownedPath } from '../lib/user-journeys'
import { tryName } from './areas/z-misiuni'

test('T686 @P2 @f:misiuni.validare-nume @f:misiuni.izolare — Două misiuni cu același nume nu își împart folderul', async ({ app }, info) => {
  const name = `Dublură ${Date.now()}`
  const first = await tryName(app, info, name)
  const second = await tryName(app, info, name)
  expect(first.outcome).toBe('creat')
  if (second.outcome === 'refuzat') return // refuz clar al dublurii e acceptat
  const [a, b] = [first.added[0], second.added[0]]
  expect(a.id).not.toBe(b.id)
  expect(path.resolve(a.rootDir).toLowerCase()).not.toBe(path.resolve(b.rootDir).toLowerCase())
  await fs.writeFile(path.join(await ownedPath(app, a.rootDir), 'doar-in-a.txt'), 'A')
  await expect(fs.stat(path.join(await ownedPath(app, b.rootDir), 'doar-in-a.txt'))).rejects.toThrow()
})
