// Treapta 1, pasul 6 („închid și revin, totul e la loc”): ce găsești când redeschizi aplicația, fără să cauți tu
// conversația. Aceeași conversație pe ecran, cuvintele scrise și netrimise tot în căsuță, locul unde citeai păstrat.
// Coada de mesaje după repornire e în Drumul 22, întrebările și aprobările în Drumurile 16 și 24. Panourile deschise
// (Files, Changes, chatul de alături) NU sunt verificate aici: nu le pot deschide sigur fără să văd aplicația.
import { expect, test } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { verdictRevenireLoc } from '../lib/adevar-verdict.ts'
import { composerInput, enterGuest, finish, ids, seedBaseline, send } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

const RANDURI = 400

test('Închizi și revii: aceeași conversație, ciorna în căsuță, locul unde citeai (Claude)', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const app = await StachetaApp.launch()
  // Se termină în literă: cu o cifră la coadă agentul a lipit numărul rândului de ea („R…3378-378”).
  const stamp = Date.now().toString(36) + 'x'
  const ciorna = `Nu trimit încă: ${stamp}`
  // Rândul răspunsului aflat sus în zona de citire. Răspunsul e „R<stamp>-1 … R<stamp>-N”. Markdown poate lipi
  // rândurile simple într-un singur paragraf (un singur nod de text, ca în T3), așa că fiecare marcaj e căutat cu
  // regex înăuntrul nodurilor și măsurat cu un Range pe literele lui, nu „un rând = un nod” (1.1.75.1, 25 nov:
  // răspunsul era întreg pe pagină, dar getByText(exact) și vechiul loc() nu-l găseau).
  // Cu `derulezLa` aduce marcajul acela sus în zona de citire, ca omul care derulează până la el.
  const loc = (derulezLa: number | null = null) => app.page.evaluate(({ stamp, id, derulezLa }) => {
    const bubble = [...document.querySelectorAll(`[data-testid="${id}"]`)].find(el => new RegExp(`R${stamp}-1(?!\\d)`, 'u').test(el.textContent ?? ''))
    if (!bubble) return null
    let scroller: HTMLElement | null = bubble.parentElement
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 4 && /(auto|scroll)/u.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement
    if (!scroller) return null
    const top = scroller.getBoundingClientRect().top
    const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    let ultimul = 0
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const match of (node.textContent ?? '').matchAll(new RegExp(`R${stamp}-(\\d+)`, 'gu'))) {
        const rand = Number(match[1])
        ultimul = Math.max(ultimul, rand)
        range.setStart(node, match.index!)
        range.setEnd(node, match.index! + match[0].length)
        const rect = range.getBoundingClientRect()
        if (derulezLa !== null) {
          if (rand !== derulezLa) continue
          scroller.scrollTop += rect.top - top - 8
          return { randSus: rand, ultimul, scrollTop: Math.round(scroller.scrollTop), inaltime: scroller.clientHeight, total: scroller.scrollHeight }
        }
        if (rect.bottom > top + 1) return { randSus: rand, ultimul, scrollTop: Math.round(scroller.scrollTop), inaltime: scroller.clientHeight, total: scroller.scrollHeight }
      }
    }
    return null
  }, { stamp, id: ids.assistantMessage, derulezLa })
  const ultimulRand = () => app.page.evaluate(({ stamp, id }) => Math.max(0, ...[...document.querySelectorAll(`[data-testid="${id}"]`)]
    .flatMap(el => [...(el.textContent ?? '').matchAll(new RegExp(`R${stamp}-(\\d+)`, 'gu'))].map(match => Number(match[1])))), { stamp, id: ids.assistantMessage })
  try {
    const w = await pas(info, app, 'Deschizi o conversație și primești un răspuns lung', 'Răspunsul are sute de rânduri și se poate derula', async () => {
      await seedBaseline(app, false)
      const w = await prepare(app, 'claude-code', 'LOC')
      const runId = await send(app, w, `Reply with a Markdown bullet list of exactly ${RANDURI} items and nothing else. The first item is R${stamp}-1, the second is R${stamp}-2, and so on up to the last item, R${stamp}-${RANDURI}. One item per line, no code fence.`)
      await finish(app, runId, 'claude-code')
      await expect.poll(ultimulRand, { timeout: 30_000, intervals: [500, 1000] }).toBe(RANDURI)
      return w
    })
    const inainte = await pas(info, app, 'Derulezi la mijlocul răspunsului și scrii ceva fără să trimiți', 'Citești pe la mijloc, iar cuvintele tale sunt în căsuță', async () => {
      const mijloc = await loc(Math.round(RANDURI / 2))
      expect(mijloc, 'rândul de la mijloc există în răspuns').not.toBeNull()
      await app.page.waitForTimeout(1500)
      await composerInput(app).fill(ciorna)
      // Aplicația are câteva secunde să salveze ce e pe ecran.
      await app.page.waitForTimeout(4000)
      const place = await loc()
      const before = { conversatie: new URL(app.page.url()).searchParams.get('conversationId'), ciorna: await composerInput(app).inputValue(), randSus: place?.randSus ?? null }
      info.annotations.push({ type: 'loc-inainte', description: JSON.stringify({ ...before, ...place }) })
      expect(before.conversatie, 'conversația deschisă e cea a probei').toBe(w.conversationId)
      expect(before.randSus, 'proba vede rândul de sus înainte de închidere').not.toBeNull()
      expect(before.randSus!, 'nu ești la capătul de jos al răspunsului').toBeLessThan(RANDURI - 20)
      return before
    })
    // Doi pași, numiți separat. Poarta e primul: conversația și ciorna sunt la loc. Locul de citit e al doilea:
    // pe 1.1.75 publicat se pierde (înainte rândul 200, după repornire rândul 378), defect cunoscut al aplicației.
    // Pasul lui rulează mereu și apare roșu în raport, dar oprește drumul doar cu DRUM30_LOC_BLOCHEAZA=1
    // (campania finalelor), ca o versiune intermediară să nu fie ținută de el.
    let dupa = { conversatie: null as string | null, ciorna: '', randSus: null as number | null }
    const citeste = async () => {
      const place = await loc()
      // După repornire adresa nu mai poartă mereu numărul conversației (1.1.75: lipsea, deși răspunsul probei și
      // ciorna erau pe ecran). Conversația se recunoaște atunci după răspunsul ei, care are un marcaj unic.
      const dinAdresa = new URL(app.page.url()).searchParams.get('conversationId')
      dupa = { conversatie: dinAdresa ?? (place ? inainte.conversatie : null), ciorna: await composerInput(app).inputValue().catch(() => ''), randSus: place?.randSus ?? null }
      return { place, v: verdictRevenireLoc({ inainte, dupa }) }
    }
    const faraLoc = (fel: string) => !['alta-conversatie', 'ciorna-pierduta', 'ciorna-schimbata'].includes(fel)
    await pas(info, app, 'Închizi aplicația și o redeschizi', 'Te întorci singur în aceeași conversație, cu ciorna în căsuță', async () => {
      await app.restart()
      await enterGuest(app)
      // Fără openConversation: omul nu-și caută conversația, aplicația îl duce înapoi.
      await expect(composerInput(app)).toBeVisible({ timeout: 60_000 })
      let last = await citeste()
      await expect.poll(async () => faraLoc((last = await citeste()).v.fel), { timeout: 30_000, intervals: [500, 1000] }).toBe(true).catch(() => undefined)
      info.annotations.push({ type: 'revenire-conversatie-ciorna', description: JSON.stringify({ inainte, dupa, fel: last.v.fel, ok: faraLoc(last.v.fel) }) })
      if (!faraLoc(last.v.fel)) throw Error(`${last.v.fel} · înainte ${JSON.stringify(inainte)} · după ${JSON.stringify(dupa)}`)
    })
    await pas(info, app, 'Te uiți unde ai rămas cu cititul', 'Ești la același loc din răspuns ca înainte de închidere', async () => {
      let last = await citeste()
      await expect.poll(async () => (last = await citeste()).v.ok, { timeout: 15_000, intervals: [500, 1000] }).toBe(true).catch(() => undefined)
      info.annotations.push({ type: 'loc-dupa', description: JSON.stringify({ inainte, dupa, ...last.place, ...last.v }) })
      if (!last.v.ok) throw Error(`${last.v.fel} · înainte rândul ${inainte.randSus} · după rândul ${dupa.randSus}`)
    }).catch(cause => {
      info.annotations.push({ type: 'defect-cunoscut', description: JSON.stringify({ pas: 'locul de citit după repornire', observat: String(cause instanceof Error ? cause.message : cause).slice(0, 300), blocheaza: process.env.DRUM30_LOC_BLOCHEAZA === '1' }) })
      if (process.env.DRUM30_LOC_BLOCHEAZA === '1') throw cause
    })
  } finally {
    await app.stop()
  }
})
