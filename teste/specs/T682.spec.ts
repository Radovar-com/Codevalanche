import { test, expect } from '../fixtures/installed'
import { tryName } from './areas/z-misiuni'

test('T682 @P2 @f:misiuni.validare-nume — 120 de emoji (240 de unități UTF-16) sunt acceptate și salvate exact', async ({ app }, info) => {
  const name = '🙂'.repeat(120)
  const result = await tryName(app, info, name)
  expect(result.outcome, 'Limita de 120 se numără în caractere reale, nu în unități UTF-16.').toBe('creat')
  expect(result.added[0].name).toBe(name)
})
