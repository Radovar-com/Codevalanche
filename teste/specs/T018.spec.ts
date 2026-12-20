import { test, expect } from '../fixtures/installed'
test('T018 puntea aplicației și pulsul testului sunt inițializate împreună', { tag:'@P2' }, async({app})=>{
  expect((await app.pulse()).testMode).toBe(true)
  expect(await app.page.evaluate(()=>typeof(window as Window & {codevalancheDesktop?:unknown}).codevalancheDesktop)).toBe('object')
})
