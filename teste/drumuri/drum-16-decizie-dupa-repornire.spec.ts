import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { claudeApprovalTask, enterGuest, expectFile, finish, history, ids, openConversation, readRun, response, seedBaseline, selectPermission, send } from '../lib/user-journeys.ts'
import { observaAprobarea } from '../lib/adevar.ts'
import { cereriAprobare, turePreluare, verdictAprobare } from '../lib/adevar-verdict.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

// Drumul 16 (24 nov 2026, strategia de testare, Treapta 1 „închid și revin, totul e la loc”): agentul îți cere o
// decizie (aprobarea unei comenzi). Închizi aplicația înainte să răspunzi și o redeschizi. Decizia trebuie să fie
// tot acolo, o singură dată, pentru aceeași cerere a agentului; răspunzi, iar comanda rulează o dată.
// Proba de adevăr citește separat ecranul (cardul) și agentul (cererile lui în așteptare), înainte și după.
test('Decizia la care nu ai răspuns e la loc după ce închizi și redeschizi (Claude)', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const app = await StachetaApp.launch()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const w = await pas(info, app, 'Deschizi o conversație nouă pe Claude, cu „Întreabă înainte”', 'Conversația e gata', async () => {
      await seedBaseline(app, false)
      const w = await prepare(app, 'claude-code', 'DEC')
      await selectPermission(app, 'claude-code', 'ask')
      return w
    })
    // O scriere pe care Claude o întreabă la oricine: comanda PowerShell de până acum nu mai cerea aprobare
    // pe un calculator ale cărui setări Claude o permit deja (24 nov, „Expected > 0” din vina probei).
    const task = claudeApprovalTask(`decizie-${randomUUID()}.txt`, 'X')
    const prompt = task.prompt
    const { runId, inainte } = await pas(info, app, 'Agentul îți cere o decizie', 'Apare o singură cerere de aprobare, iar agentul o așteaptă', async () => {
      const runId = await send(app, w, prompt)
      await expect.poll(async () => (await readRun(app, runId)).state?.pendingApprovalIds.length, { timeout: 120_000, intervals: [250, 500, 1000] }).toBeGreaterThan(0)
      await expect(app.page.getByTestId(ids.approvalCard)).toBeVisible()
      const inainte = await observaAprobarea(app, runId)
      expect(inainte.carduri, 'o singură cerere pe ecran').toBe(1)
      expect(inainte.inAsteptare, 'agentul așteaptă o singură cerere').toHaveLength(1)
      expect(inainte.text, 'cardul numește fișierul cerut').toContain(task.relative.split('/').at(-1))
      return { runId, inainte }
    })
    // Procesul agentului moare odată cu aplicația, deci cererea lui nu mai poate primi răspuns. Prin
    // construcție tura se încheie întreruptă, cererea e notată ca expirată la repornire, iar cardul RĂMÂNE ca loc
    // de răspuns. Pe installerul 1.1.75 proba cerea o cerere vie pe tura veche și numea cardul păstrat „fantomă”.
    const dupa = await pas(info, app, 'Închizi și redeschizi fără să răspunzi', 'Aceeași cerere e pe ecran o singură dată, ca loc de răspuns', async () => {
      await app.restart(); await enterGuest(app); await openConversation(app, w)
      let dupa = await observaAprobarea(app, runId)
      // Ecranul are câteva secunde să se încarce; verdictul se ia pe ultima citire.
      await expect.poll(async () => verdictAprobare(inainte, dupa = await observaAprobarea(app, runId)).ok, { timeout: 30_000, intervals: [500, 1000] }).toBe(true).catch(() => undefined)
      const v = verdictAprobare(inainte, dupa)
      info.annotations.push({ type: 'decizie', description: JSON.stringify({ runId, inainte, dupa, ...v }) })
      if (!v.ok) throw new Error(`${v.fel}: înainte ${JSON.stringify(inainte)} · după ${JSON.stringify(dupa)}`)
      return { ...dupa, fel: v.fel }
    })
    await pas(info, app, 'Răspunzi „Permite o dată”', 'Agentul primește răspunsul, scrierea se face o singură dată, cererea dispare, fișierul apare', async () => {
      await app.page.getByTestId(ids.approvalAllow).click()
      let finala = runId
      const urme: Record<string, unknown> = { cale: dupa.fel }
      if (dupa.fel === 'pastrata-pentru-raspuns') {
        // Răspunsul pornește o tură de preluare în aceeași conversație; agentul întreabă din nou, de data
        // asta cu cineva care ascultă, iar al doilea „Permite o dată” lasă scrierea să se facă.
        const tureInainte = new Set((await history(app, w)).map(row => row.runId))
        let preluari: string[] = []
        await expect.poll(async () => (preluari = turePreluare((await readRun(app, runId)).events ?? [])).length, { timeout: 120_000, intervals: [250, 500, 1000] }).toBe(1)
        finala = preluari[0]!
        await expect.poll(async () => (await readRun(app, finala)).state?.pendingApprovalIds.length, { timeout: 180_000, intervals: [250, 500, 1000] }).toBe(1)
        // Exact ce spune construcția: o singură tură nouă, o singură cerere nouă, iar răspunsul dat pe cardul
        // vechi nu a executat nimic (fișierul încă nu există).
        const tureNoi = (await history(app, w)).map(row => row.runId).filter(id => !tureInainte.has(id))
        const cereriNoi = cereriAprobare((await readRun(app, finala)).events ?? [])
        const fisierInainte = (await response(app, `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/files?${new URLSearchParams({ path: task.relative })}`)).status
        urme.tureNoi = tureNoi; urme.cereriInPreluare = cereriNoi.cerute.length; urme.fisierInainteDeADouaAprobare = fisierInainte
        expect(tureNoi, 'tura de preluare e în conversație; alte ture pornite singur de Claude se notează, nu se numără').toContain(finala)
        expect(cereriNoi.cerute, 'agentul întreabă din nou o singură dată').toHaveLength(1)
        expect(cereriNoi.cerute[0], 'e o cerere nouă, nu cea încheiată de repornire').not.toBe(inainte.inAsteptare[0])
        expect(fisierInainte, 'răspunsul vechi nu a scris nimic: fișierul nu există înainte de a doua aprobare').toBe(404)
        await expect(app.page.getByTestId(ids.approvalCard).filter({ visible: true })).toHaveCount(1)
        const aDoua = await observaAprobarea(app, finala)
        urme.preluare = finala; urme.aDouaCerere = aDoua
        expect(aDoua.stare, 'a doua cerere e vie, în tura de preluare').toBe('waiting_approval')
        await app.page.getByTestId(ids.approvalAllow).click()
      }
      // Tura de preluare e pornită de aplicație, nu de un Send al probei: se judecă după starea ei și după fișier.
      // finish() numără bulele de răspuns de după un Send și, pe 1.1.75 refăcut, a picat aici deși tura mergea.
      if (finala === runId) await finish(app, finala, 'claude-code')
      else {
        await expect.poll(async () => String((await readRun(app, finala)).state?.status), { timeout: 240_000, intervals: [500, 1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/u)
        expect(String((await readRun(app, finala)).state?.status), 'tura de preluare se încheie cu succes').toBe('finished')
      }
      await expect(app.page.getByTestId(ids.approvalCard).filter({ visible: true })).toHaveCount(0)
      await expectFile(app, w, task.relative, task.content)
      // Al doilea clic nu a pornit o a doua tură de preluare, iar după final nu mai apare niciuna.
      urme.preluariLaFinal = turePreluare((await readRun(app, runId)).events ?? []).length
      urme.tureLaFinal = (await history(app, w)).length
      expect(urme.preluariLaFinal, 'o singură tură de preluare pentru o singură decizie').toBe(dupa.fel === 'pastrata-pentru-raspuns' ? 1 : 0)
      expect(turePreluare((await readRun(app, finala)).events ?? []), 'tura de preluare nu a predat mai departe').toEqual([])
      const final = cereriAprobare((await readRun(app, finala)).events ?? [])
      urme.cereriInTuraFinala = final.cerute.length; urme.aprobateInTuraFinala = final.aprobate.length
      info.annotations.push({ type: 'raspuns-aprobare', description: JSON.stringify({ runId, ...urme }) })
      expect(final.cerute, 'agentul a întrebat o singură dată în tura în care a scris').toHaveLength(dupa.fel === 'pastrata-pentru-raspuns' ? 1 : inainte.cerute.length)
    })
  } finally { await app.stop() }
})
