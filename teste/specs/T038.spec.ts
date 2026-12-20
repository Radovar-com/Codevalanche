import { test, expect } from '../fixtures/installed'
import { seedBaseline } from '../lib/user-journeys'
import { prepareProjectTabs, switchProjectTab } from './helpers/project-switch'

test('T038 @P2 — Schimbarea proiectului folosește carduri, taburi și Files reale', async ({ app }) => {
  const [alfa, beta] = (await seedBaseline(app)).projects
  const page = new Proxy(app.page, { get(target, key) {
    if (key === 'goto' || key === 'reload' || key === 'keyboard') throw new Error('Proba trebuie să folosească controalele reale, fără goto/reload sau tastatură sintetică.')
    const value = Reflect.get(target, key, target)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  await prepareProjectTabs(page, [alfa!, beta!])
  const elapsed = await switchProjectTab(page, alfa!, beta!)
  expect(elapsed).toBeLessThanOrEqual(5000)
})
