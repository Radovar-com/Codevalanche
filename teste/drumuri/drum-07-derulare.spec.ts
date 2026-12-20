import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { enterGuest, finish, ids, send } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

// Drumul 7 (1.1.73.10, cerut de Maintainer pe 23 nov), măsurat în fereastra aplicației, nu din capturi:
// (a) mesajul abia trimis nu sare după ce s-a așezat; (b) o conversație cu un bloc lung de cod derulează lin.

/** Poziția verticală a ultimului mesaj al tău, la fiecare cadru, cât `ms`. */
const trackLastUserMessage = (app: StachetaApp, testId: string, ms: number) => app.page.evaluate(async ({ testId, ms }) => {
  const tops: number[] = []
  const end = performance.now() + ms
  const describe = (el: Element, depth: number): string => {
    const r = el.getBoundingClientRect()
    const id = el.getAttribute('data-testid') ?? ''
    const kids = depth > 0 ? Array.from(el.children).map(c => describe(c, depth - 1)).join(',') : ''
    const mid = el.getAttribute('data-message-id'); return `${el.tagName.toLowerCase()}${id ? '#' + id : ''}${mid ? '@' + mid : ''}[${Math.round(r.height)}]${kids ? '{' + kids + '}' : ''}`
  }
  const w = window as unknown as { __tail?: string[] }
  w.__tail = w.__tail ?? []
  let prev = NaN
  // Ce se PICTEAZĂ: un cadru citit în requestAnimationFrame vede DOM-ul nou înainte ca aplicația
  // să-și corecteze derularea (în ResizeObserver, tot înainte de pictare). Un ResizeObserver creat
  // după al aplicației rulează după el, în același cadru, și înlocuiește citirea cadrului.
  const read = (replace: boolean) => {
      const all = document.querySelectorAll(`[data-testid="${testId}"]`)
      const last = all[all.length - 1] as HTMLElement | undefined
      if (last) {
        const top = Math.round(last.getBoundingClientRect().top * 10) / 10
        if (top !== prev) {
          let row: Element = last
          while (row.parentElement && row.parentElement.children.length < 2) row = row.parentElement
          const parent = row.parentElement
          const after = parent ? Array.from(parent.children).slice(Array.from(parent.children).indexOf(row)).map(c => describe(c, 3)).join(' | ') : ''
          const sc = (() => { let e: HTMLElement | null = last; while (e && !(e.scrollHeight > e.clientHeight + 4 && getComputedStyle(e).overflowY !== 'visible')) e = e.parentElement; return e })()
          w.__tail!.push(`top=${top} sh=${sc?.scrollHeight} st=${Math.round(sc?.scrollTop ?? -1)} sp=${(document.querySelector('[data-testid="chat-anchor-spacer"]') as HTMLElement | null)?.style.height ?? '-'} tail=${sc ? Array.from(sc.children).map(c => describe(c, 1)).join(',') : ''} :: ${after}`)
          prev = top
        }
        if (replace && tops.length) tops[tops.length - 1] = top; else tops.push(top)
      }
  }
  const lastMessage = () => Array.from(document.querySelectorAll(`[data-testid="${testId}"]`)).pop() as HTMLElement | undefined
  let scroller: HTMLElement | null = lastMessage() ?? null
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 4 && getComputedStyle(scroller).overflowY !== 'visible')) scroller = scroller.parentElement
  const painted = new ResizeObserver(() => read(true))
  if (scroller?.firstElementChild) painted.observe(scroller.firstElementChild)
  await new Promise<void>(done => {
    // Fereastra se închide ÎNAINTE de o citire nouă: ultima citire din requestAnimationFrame a primit
    // deja, în cadrul ei, înlocuirea cu ce s-a pictat. Altfel (23 nov, 1.1.74.1) ultimul cadru rămânea
    // citit înainte de corecția aplicației și apărea ca un „salt” de 30 px care nu s-a pictat niciodată.
    const frame = () => {
      if (performance.now() >= end) { done(); return }
      read(false)
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })
  painted.disconnect()
  return tops
}, { testId, ms })

test('Mesajul trimis nu sare, iar un bloc lung de cod derulează lin (Claude)', async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const app = await StachetaApp.launch()
  // Orice eroare a paginii (o pagină „couldn't load” are o cauză) se scrie în ieșirea drumului.
  app.page.on('pageerror', error => console.log('[drum-07-pageerror] ' + (error.stack ?? String(error)).slice(0, 3000)))
  app.page.on('console', message => { if (message.type() === 'error') console.log('[drum-07-console] ' + message.text().slice(0, 2000)) })
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const w = await pas(info, app, 'Deschizi o conversație nouă pe Claude', 'Conversația e gata', () => prepare(app, 'claude-code', 'DER'))
    await pas(info, app, 'Ceri un răspuns cu un bloc lung de cod', 'Răspunsul are un bloc de cod lung', async () => {
      const runId = await send(app, w, 'Reply with exactly one fenced javascript code block of 400 lines: line N is `const value_N = N * 2 // line N`. Nothing before or after the block. Do not use tools.')
      await finish(app, runId, 'claude-code')
      const reply = app.page.getByTestId(ids.assistantMessage).last()
      await expect(reply.getByText('const value_1 =').first()).toBeVisible({ timeout: 60_000 })
      // Blocul lung se deschide întreg („Show all”), ca derularea să treacă prin toate liniile.
      const all = reply.getByRole('button', { name: /400/u })
      if (await all.count()) await all.first().click()
      await expect(reply.getByText('const value_400 =').first()).toBeAttached({ timeout: 10_000 })
    })
    await pas(info, app, 'Trimiți un mesaj scurt', 'Mesajul se așază și apoi nu mai sare, nici când vine răspunsul', async () => {
      const users = app.page.getByTestId(ids.userMessage)
      const count = await users.count()
      const runId = await send(app, w, 'Reply exactly DERULARE_OK. Do not use tools.')
      await expect(users).toHaveCount(count + 1, { timeout: 30_000 })
      await expect(users.last()).toBeInViewport({ timeout: 10_000 })
      // Se așază (derularea până la el), apoi îl urmărim cadru cu cadru cât vine răspunsul.
      const lastUserMessage = await users.last().elementHandle()
      await lastUserMessage.waitForElementState('stable', { timeout: 10_000 })
      const tops = await trackLastUserMessage(app, ids.userMessage, 5000)
      await finish(app, runId, 'claude-code')
      const settled = await trackLastUserMessage(app, ids.userMessage, 1500)
      const all = [...tops, ...settled]
      const jump = Math.max(...all) - Math.min(...all)
      // Doar schimbările, cu indicele cadrului, ca să se vadă forma mișcării (lunecare lentă vs salt).
      const changes = all.flatMap((top, i) => (i === 0 || top !== all[i - 1] ? [`${i}:${top}`] : [])).join(' ')
      console.log('[drum-07-tail]\n' + (await app.page.evaluate(() => ((window as unknown as { __tail?: string[] }).__tail ?? []).join('\n'))))
      console.log(`[drum-07] pozitii ${tops.length}+${settled.length}: ${changes}`)
      expect(all.length, 'cadre măsurate').toBeGreaterThan(60)
      // Răspunsul crește sub mesaj și lista îl urmărește în jos, deci mesajul urcă (normal, ca în T3/Codex).
      // Un salt e mișcarea înapoi: mesajul coboară după ce s-a așezat sau urcă și coboară alternativ.
      const down = all.reduce((worst, top, i) => (i === 0 ? worst : Math.max(worst, top - all[i - 1])), 0)
      const reversals = all.slice(1).reduce((acc, top, i) => {
        const delta = top - all[i]
        if (Math.abs(delta) <= 1) return acc
        const dir = Math.sign(delta)
        return { last: dir, count: acc.last !== 0 && dir !== acc.last ? acc.count + 1 : acc.count }
      }, { last: 0, count: 0 }).count
      expect(down, `mesajul trimis a coborât ${down}px după ce s-a așezat (${changes})`).toBeLessThanOrEqual(2)
      expect(reversals, `mesajul a sărit sus-jos de ${reversals} ori (${changes})`).toBe(0)
      return { cadre: all.length, urcareTotalaPx: jump, coborareMaximaPx: down }
    })
    await pas(info, app, 'Derulezi prin blocul lung de cod', 'Derularea e lină: niciun cadru blocat', async () => {
      const code = app.page.getByTestId(ids.assistantMessage).getByText('const value_1 =').first()
      await code.scrollIntoViewIfNeeded()
      const box = await code.boundingBox()
      expect(box).not.toBeNull()
      await app.page.mouse.move(box!.x + Math.min(200, box!.width / 2), box!.y + Math.min(150, box!.height / 2))
      const measuring = app.page.evaluate(async () => {
        const gaps: number[] = []
        let last = performance.now()
        const end = last + 6000
        await new Promise<void>(done => {
          const frame = (now: number) => { gaps.push(now - last); last = now; if (now < end) requestAnimationFrame(frame); else done() }
          requestAnimationFrame(frame)
        })
        return gaps
      })
      for (let step = 0; step < 50; step += 1) {
        await app.page.mouse.wheel(0, step < 25 ? 160 : -160)
        await app.page.waitForTimeout(60)
      }
      const gaps = await measuring
      const slow = gaps.filter(gap => gap > 50).length
      const worst = Math.max(...gaps)
      expect(gaps.length, 'cadre măsurate').toBeGreaterThan(100)
      expect(worst, `cel mai lung cadru: ${Math.round(worst)} ms`).toBeLessThan(200)
      expect(slow, `${slow} cadre peste 50 ms din ${gaps.length}`).toBeLessThanOrEqual(3)
      return { cadre: gaps.length, cadreLente: slow, celMaiLungMs: Math.round(worst) }
    })
  } finally { await app.stop() }
})
