import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { readFileSync } from 'node:fs'

// F2 · Fiecare piesă din Vitrina: captură comparată cu cea aprobată și
// verificare de accesibilitate (axe-core) pe aceeași piesă.
// 24 nov 2026: lista aprobată de piese (teste/vizual/vitrina-piese.json). Înainte testul cerea doar „peste 10”,
// deci o piesă care nu se mai desena ieșea din verificare odată cu ea, iar una nouă își scria singură prima captură.
const LISTA = JSON.parse(readFileSync(new URL('./vitrina-piese.json', import.meta.url), 'utf8')) as { piese: string[]; faraReferinta: string[] }
const slug = (text: string) => text.normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase()

test('Vitrina, piesă cu piesă', async ({ page }, info) => {
  test.setTimeout(300_000)
  await page.goto('/vitrina')
  const pieces = page.locator('code[title]').locator('xpath=../..')
  await expect(pieces.first()).toBeVisible({ timeout: 30_000 })
  await page.evaluate(() => document.fonts.ready)
  const count = await pieces.count()
  expect(count).toBeGreaterThan(10)
  const names: string[] = []
  const seen = new Set<string>()
  const a11y: string[] = []
  for (let i = 0; i < count; i++) {
    const piece = pieces.nth(i)
    const title = (await piece.locator('code[title]').first().getAttribute('title')) ?? ''
    const name = (await piece.locator(':scope > div').first().innerText()).split('\n')[0]!.trim()
    names.push(name)
    let key = slug(name || title) || `piesa-${i}`
    while (seen.has(key)) key += '-2'
    seen.add(key)
    await piece.scrollIntoViewIfNeeded()
    await test.step(key, async () => {
      if (LISTA.faraReferinta.includes(key)) info.annotations.push({ type: 'fara-referinta', description: key })
      else await expect.soft(piece).toHaveScreenshot(`${key}.png`)
      const id = `vitrina-piesa-${i}`
      await piece.evaluate((el, value) => el.setAttribute('data-vitrina-piesa', value), id)
      const result = await new AxeBuilder({ page }).include(`[data-vitrina-piesa="${id}"]`)
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      for (const v of result.violations) a11y.push(`${key}: ${v.id} (${v.impact}) × ${v.nodes.length} — ${v.help} — ${v.nodes.map(n => n.failureSummary?.split('\n').slice(1, 2).join(' ').trim() + ' @ ' + n.html.slice(0, 160)).join(' | ')}`)
    })
  }
  expect.soft([...names].sort(), 'Vitrina desenează exact piesele din lista aprobată').toEqual([...LISTA.piese].sort())
  await info.attach('accesibilitate.txt', { body: a11y.join('\n') || 'Fără probleme.', contentType: 'text/plain' })
  expect.soft(a11y, 'Probleme de accesibilitate găsite de axe-core').toEqual([])
})
