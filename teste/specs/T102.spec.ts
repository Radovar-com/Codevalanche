import { test, expect } from '../fixtures/installed'
import { source, openSide, mainInput, sideInput, report, content } from './areas/d'

test('T102 @P2 — Ciornele din chat și side chat rămân separate', async ({ app }) => {
  test.setTimeout(240_000)
  const { w, entries } = await source(app, 'T102')
  const child = await openSide(app, w)
  await mainInput(app).fill('T102_MAIN_DRAFT_șț')
  await sideInput(app).fill('T102_SIDE_DRAFT_âî')
  await app.page.getByTestId('codevalanche-pane-close-chat').click()
  await expect(mainInput(app)).toHaveValue('T102_MAIN_DRAFT_șț')
  await app.page.getByTestId('codevalanche-pane-bar-chat').click()
  await expect(sideInput(app)).toHaveValue('T102_SIDE_DRAFT_âî')
  await expect(mainInput(app)).toHaveValue('T102_MAIN_DRAFT_șț')
  expect(content(await report(app, w))).toEqual(content(entries))
  expect(content(await report(app, child))).toEqual(content(entries))
})
