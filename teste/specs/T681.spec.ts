import { test, expect } from '../fixtures/installed'
import { tryName } from './areas/z-misiuni'

test('T681 @P2 @f:misiuni.validare-nume @f:misiuni.creare — Misiune cu nume gol sau doar spații: nu se creează nimic', async ({ app }, info) => {
  for (const name of ['', '   ', '\t \u00a0 ']) {
    const result = await tryName(app, info, name)
    expect(result.outcome, `Numele „${JSON.stringify(name)}” nu are voie să creeze o misiune.`).toBe('refuzat')
  }
})
