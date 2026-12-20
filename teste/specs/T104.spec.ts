import { test, expect } from '../fixtures/installed'
import { source, openSide, conversations, report, content, sideInput, tabs, sideReply } from './areas/d'

test('T104 @P2 — Side chat răspunde separat și se redeschide cu aceeași identitate', async ({ app }) => {
  test.setTimeout(360_000)
  const { w, entries } = await source(app, 'T104')
  const child = await openSide(app, w)
  await sideReply(app, child, 'Reply exactly T104_SIDE_ONLY. Do not use tools or modify files.', 'T104_SIDE_ONLY')
  const saved = content(await report(app, child))
  expect(saved.length).toBeGreaterThan(content(entries).length)
  expect(content(await report(app, w))).toEqual(content(entries))
  await sideInput(app).fill('T104_KEEP_THIS_DRAFT')
  const ids = (await conversations(app, w)).map(row => row.id).sort()
  await app.page.getByTestId('codevalanche-pane-close-chat').click()
  await expect(app.page.getByTestId('codevalanche-studio-side-chat')).toBeHidden()
  await app.page.getByTestId('codevalanche-pane-bar-chat').click()
  await expect(sideInput(app)).toHaveValue('T104_KEEP_THIS_DRAFT')
  await expect(tabs(app)).toHaveCount(1)
  expect((await conversations(app, w)).map(row => row.id).sort()).toEqual(ids)
  expect(content(await report(app, child))).toEqual(saved)
})
