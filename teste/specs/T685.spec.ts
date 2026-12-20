import { test, expect } from '../fixtures/installed'
import { expectSafeFolder, tryName } from './areas/z-misiuni'

test('T685 @P2 @f:misiuni.validare-nume @f:proiecte.validare-nume — Nume cu < > : " / \\ | ? * și cu punct sau spațiu la final: afișat exact, folder valid', async ({ app }, info) => {
  for (const name of ['Plan <a>:"b"/c\\d|e?f*', 'Misiune finală.', 'Misiune cu spațiu la final ', '..', '../../ieșire']) {
    const result = await tryName(app, info, name)
    if (result.outcome === 'refuzat') continue // refuz curat e permis; verificat în tryName
    expectSafeFolder(result.added[0].rootDir)
    expect(result.added[0].name.trim()).toBe(name.trim())
    expect(result.added[0].rootDir).not.toContain('..')
  }
})
