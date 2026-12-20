// Treapta 1, pasul 6: după redeschidere omul găsește conversațiile și poate răspunde aceleiași întrebări.
import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { agentDelegat, buleCu, conversatiiSalvate, observaIntrebarea, optiuneIntrebare, pregatesteCoordonator, turaDelegata } from '../lib/adevar.ts'
import { liniiRevenire, numaraReluari, raspunsLaIntrebare, turePreluare, verdictIntrebare, verdictRevenire } from '../lib/adevar-verdict.ts'
import { enterGuest, seedBaseline, history, openConversation, ownedPath, readRun, send, turnPrompt } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

for (const harness of ['codex', 'claude-code'] as const) {
test(`Redeschizi în timpul lucrului și continui o singură dată (${harness === 'codex' ? 'Codex' : 'Claude'})`, async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const app = await StachetaApp.launch()
  const marker = `REVENIRE_${Date.now().toString(36)}`
  const filename = `${marker}.txt`
  const prompt = `Using separate shell commands, append START to ${filename} with a newline, run sleep 50, then append END with a newline. If interrupted and resumed, read the file first and append only the missing line. Then reply exactly ${marker}.`
  try {
    const { w, runId } = await pas(info, app, 'Pornești o tură cu efect vizibil', 'Conversația este deschisă și tura are un ID', async () => {
      await seedBaseline(app, false)
      const w = await prepare(app, harness, 'REV')
      return { w, runId: await send(app, w, prompt) }
    })
    const file = await ownedPath(app, path.join(w.rootDir, filename))
    const lines = async () => liniiRevenire(await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    }))
    const previous = await pas(info, app, 'Închizi cât agentul încă lucrează', 'Fișierul conține numai START', async () => {
      await expect.poll(lines, { timeout: 90_000 }).toEqual(['START'])
      const inainte = await conversatiiSalvate(app, w)
      const runs = new Set((await history(app, w)).map(row => row.runId))
      expect((await readRun(app, runId)).state?.status).toBe('running')
      await app.restart()
      return { inainte, runs }
    })
    await pas(info, app, 'Redeschizi și continui', 'Datele vechi rămân și efectul se completează o singură dată', async () => {
      await enterGuest(app)
      await openConversation(app, w)
      const dupa = await conversatiiSalvate(app, w)
      const resume = app.page.getByTestId('codevalanche-session-recovery-continue')
      const status = (await readRun(app, runId)).state?.status
      if (status === 'interrupted') await expect(resume).toBeVisible({ timeout: 30_000 }).catch(() => undefined)
      const continuareOferita = await resume.isVisible()
      const sid = app.page.locator(`[data-codevalanche-sidebar-row=${JSON.stringify(w.conversationId)}]`)
      const vizibila = await sid.isVisible() && await buleCu(app, prompt).count() === 1
      if (status === 'interrupted' && continuareOferita) await resume.click()
      await expect.poll(lines, { timeout: 180_000, intervals: [250, 500] }).toContain('END').catch(() => undefined)
      // Efectul hotărăște (START și END o singură dată). Turele noi se numără doar dacă sunt reluări: tura
      // pe care aplicația o pornește ca să continue, sau sarcina trimisă din nou. Nota CLI-ului despre comanda
      // din fundal care s-a încheiat e aceeași muncă, nu o a doua reluare.
      const tureNoi = await Promise.all((await history(app, w)).filter(row => !previous.runs.has(row.runId))
        .map(async row => ({ id: row.runId, cuvinte: turnPrompt(await readRun(app, row.runId)) })))
      const continuari = numaraReluari(tureNoi, prompt)
      const efect = await lines()
      const efecte = Math.max(efect.filter(line => line === 'START').length, efect.filter(line => line === 'END').length) > 1
        ? 2 : Number(efect.join('\n') === 'START\nEND')
      const v = verdictRevenire({ ...previous, dupa, activa: w.conversationId, vizibila, continuareOferita, continuari, efecte })
      info.annotations.push({ type: 'revenire', description: JSON.stringify({
        runId, activa: w.conversationId, vizibila, continuareOferita, inainte: previous.inainte, dupa, continuari, tureNoi, efect, ...v,
      }) })
      if (!v.ok) throw Error(v.fel)
    })
  } finally {
    await app.stop()
  }
})

}

test('După revenire răspunzi întrebării agentului delegat (Claude)', async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const app = await StachetaApp.launch()
  const marker = `DECIZIE_${Date.now().toString(36)}`
  const prompt = `Alegi pentru ${marker}?`
  const optiuni = ['ROSU', 'ALBASTRU']
  const filename = `${marker}.txt`
  try {
    const { w, folder, runId } = await pas(info, app, 'Agentul delegat cere o alegere', 'O cerere reală cu două opțiuni în tura Haiku', async () => {
      await seedBaseline(app, false)
      const coord = await pregatesteCoordonator(app)
      const agent = await agentDelegat(app, coord, `Start one Claude Haiku agent with full access in this project folder. Give it exactly this instruction: Use the AskUserQuestion tool to ask one question: '${prompt}' with exactly the two labels ROSU and ALBASTRU. Once answered, append the chosen label as a line to ${filename} exactly once and reply with that label. Do not write anything before receiving the answer.`)
      await openConversation(app, agent.workspace)
      return { w: agent.workspace, folder: agent.worktreePath ?? coord.rootDir, runId: await turaDelegata(app, agent.workspace) }
    })
    const file = await ownedPath(app, path.join(folder, filename))
    const lines = async () => liniiRevenire(await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    }))
    const { inainte, conversatiiInainte } = await pas(info, app, 'Închizi fără să răspunzi', 'O singură cerere și niciun efect pe disc', async () => {
      let first = await observaIntrebarea(app, runId, prompt, optiuni)
      await expect.poll(async () => {
        first = await observaIntrebarea(app, runId, prompt, optiuni)
        return first.stare === 'waiting_user_input' && !!first.cerere && first.carduri === 1 && first.optiuniVizibile.length === 2
      }, { timeout: 120_000, intervals: [250, 500] }).toBe(true)
      expect(verdictIntrebare(first, first).fel).toBe('la-loc')
      expect(await lines()).toEqual([])
      const conversatiiInainte = await conversatiiSalvate(app, w)
      info.annotations.push({ type: 'intrebare-inainte', description: JSON.stringify({
        runId, activa: w.conversationId, inainte: first, conversatiiInainte,
      }) })
      await app.restart()
      return { inainte: first, conversatiiInainte }
    })
    const dupa = await pas(info, app, 'Redeschizi același fir', 'Identitatea cererii și cele două opțiuni sunt păstrate', async () => {
      await enterGuest(app)
      await openConversation(app, w)
      let last = await observaIntrebarea(app, runId, prompt, optiuni)
      await expect.poll(async () => {
        last = await observaIntrebarea(app, runId, prompt, optiuni)
        return verdictIntrebare(inainte, last).ok
      }, { timeout: 30_000, intervals: [250, 500] }).toBe(true).catch(() => undefined)
      const v = verdictIntrebare(inainte, last)
      const conversatiiDupa = await conversatiiSalvate(app, w)
      info.annotations.push({ type: 'intrebare-salvata', description: JSON.stringify({
        runId, activa: w.conversationId, inainte, dupa: last, conversatiiInainte, conversatiiDupa, ...v,
      }) })
      if (!v.ok) throw Error(v.fel)
      return last
    })
    await pas(info, app, 'Alegi ROSU', 'O înregistrare a răspunsului și o linie ROSU', async () => {
      await optiuneIntrebare(app.page, 'ROSU').filter({ visible: true }).first().click()
      await app.page.getByTestId('provider-question-continue').click()
      // După o repornire răspunsul e dus, prin construcție, de o tură nouă: tura întrebării notează cine preia
      // (run.recovery.decision), întrebarea ei se anulează și ea se încheie „cancelled”. Răspunsul și starea
      // finală se citesc de acolo; în aceeași tură doar când nu a fost nicio repornire.
      const citeste = async () => {
        const run = await readRun(app, runId)
        const preluari = await Promise.all(turePreluare(run.events ?? []).map(async id => {
          const next = await readRun(app, id)
          return { id, cuvinte: turnPrompt(next), stare: String(next.state?.status ?? '') }
        }))
        return raspunsLaIntrebare({ evenimenteTuraIntrebarii: run.events ?? [], preluari, stareTuraIntrebarii: String(run.state?.status ?? ''), intrebare: prompt, raspuns: 'ROSU' })
      }
      let raspuns = await citeste()
      await expect.poll(async () => {
        raspuns = await citeste()
        return raspuns.stareFinala === 'finished' && (await lines()).length > 0
      }, { timeout: 180_000, intervals: [250, 500, 1000] }).toBe(true).catch(() => undefined)
      const effect = await lines()
      const raspunsuri = raspuns.raspunsuri
      const efecte = raspuns.stareFinala === 'finished' && effect.every(line => line === 'ROSU') ? effect.length : 0
      const v = verdictIntrebare(inainte, dupa, efecte, raspunsuri)
      info.annotations.push({ type: 'raspuns-salvat', description: JSON.stringify({ runId, effect, ...raspuns, ...v }) })
      if (!v.ok) throw Error(v.fel)
    })
  } finally {
    await app.stop()
  }
})
