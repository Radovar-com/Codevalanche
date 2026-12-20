// Treapta 1, pasul 5: corectura se vede o singură dată și ajunge la agentul care muncește.
import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { agentDelegat, buleCu, comportamentUrmarire, ecranIndrumare, observaIndrumarea, pregatesteCoordonator, turaDelegata } from '../lib/adevar.ts'
import { efectIndrumare, faraBomInitial, turnBelongsTo, verdictIndrumare } from '../lib/adevar-verdict.ts'
import { composerInput, enterGuest, seedBaseline, history, ids, openConversation, ownedPath, readRun, send, turnPrompt, type BaselineProject } from '../lib/user-journeys.ts'
import { prepare } from '../specs/areas/i.ts'
import { pas } from './pas.ts'

for (const cale of ['direct', 'coordonator', 'queue'] as const) {
  test(`D23 ${cale} verifică livrarea corecturii (Claude)`, async ({}, info) => {
    test.setTimeout(15 * 60_000)
    const app = await StachetaApp.launch()
    const prefix = `indrumare_${Date.now().toString(36)}`
    const cod = `COD_${crypto.randomUUID()}`
    const primul = `${prefix}-pas1.txt`
    const alDoilea = `${prefix}-pas2.txt`
    const corectura = `At step 2 append exactly one line containing ${cod} to ${alDoilea}. Do not truncate the file.`
    // Prin Coordonator corectura face un drum în plus (tura lui, apoi livrarea), deci pasul 2 așteaptă mai mult.
    const pauza = cale === 'coordonator' ? 90 : 20
    const sarcina = `Using separate shell commands, create ${primul} with content START, then run sleep ${pauza}. Then append DEFAULT and a newline to ${alDoilea}, unless I send a correction while you work: in that case follow it instead. After step 2 reply exactly PASI_GATA.`
    const mod: 'queue' | 'live' = cale === 'queue' ? 'queue' : 'live'
    try {
      await pas(info, app, 'Fixezi comportamentul Claude', 'Steer pentru live sau Queue pentru următoarea tură', async () => {
        await seedBaseline(app, false)
        await comportamentUrmarire(app, mod === 'queue' ? 'queue' : 'steer')
      })
      const { w, runId, folder, coord } = await pas(info, app, 'Pornești pașii agentului', 'Tura reală e identificată', async () => {
        if (cale === 'coordonator') {
          const coord = await pregatesteCoordonator(app)
          const delegated = await agentDelegat(app, coord, `Start exactly one Haiku agent with full access in this project folder, then finish your turn immediately. Give it exactly this task: "${sarcina}"`)
          await openConversation(app, delegated.workspace)
          return { w: delegated.workspace, runId: await turaDelegata(app, delegated.workspace), folder: delegated.worktreePath ?? coord.rootDir, coord }
        }
        const w = await prepare(app, 'claude-code', 'IND')
        return { w, runId: await send(app, w, sarcina), folder: w.rootDir, coord: null as BaselineProject | null }
      })
      const first = await ownedPath(app, path.join(folder, primul))
      const second = await ownedPath(app, path.join(folder, alDoilea))
      const body = (file: string) => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      const matches = async () => faraBomInitial(await body(second)).split(/\r?\n/u).filter(line => line === cod).length
      const submittedAt = await pas(info, app, 'Trimiți corectura la pasul 2', 'Pasul 1 e pe disc, pasul 2 încă nu a început', async () => {
        await expect.poll(async () => (await body(first)).trim(), { timeout: 90_000, intervals: [100, 250] }).toBe('START')
        expect(await body(second)).toBe('')
        expect((await readRun(app, runId)).state?.status).toBe('running')
        const cerere = coord ? `Steer the delegated agent in its current run now. Send it this exact message: "${corectura}" Do not start another agent or touch any file.` : corectura
        if (coord) await openConversation(app, coord)
        const inainte = coord ? new Set((await history(app, coord)).map(row => row.runId)) : null
        await composerInput(app).fill(cerere)
        const start = Date.now()
        await app.page.getByTestId(ids.send).click()
        if (coord && inainte) {
          // openConversation reîncarcă pagina. Pe 1.1.74.18 proba pleca din conversație imediat după clic, iar
          // cererea nu mai ajungea la Coordonator („bula-lipsa” din vina probei). Omul vede întâi că mesajul a
          // plecat: bula lui pe ecran, căsuța goală și tura Coordonatorului pornită cu aceste cuvinte.
          await expect(buleCu(app, cerere)).toHaveCount(1, { timeout: 30_000 })
          await expect(composerInput(app)).toHaveValue('', { timeout: 10_000 })
          let primita = false
          await expect.poll(async () => {
            for (const row of (await history(app, coord)).filter(row => !inainte.has(row.runId))) {
              if (turnBelongsTo(turnPrompt(await readRun(app, row.runId)), cerere) === 'this') primita = true
            }
            return primita
          }, { timeout: 45_000, intervals: [250, 500, 1000] }).toBe(true).catch(() => undefined)
          info.annotations.push({ type: 'cerere-coordonator', description: JSON.stringify({ bula: 1, turaProprie: primita, dupaMs: Date.now() - start }) })
          await openConversation(app, w)
        }
        return start
      })
      const observation = await pas(info, app, 'Urmărești mesajul până la efect', 'O singură bulă, o singură linie, în tura așteptată', async () => {
        const limita: NonNullable<Parameters<typeof verdictIndrumare>[0]['limita']> = { masuratLaMs: null, elementVazut: false, blocat: false }
        const deadline = expect.poll(async () => {
          if (Date.now() - submittedAt < 30_000) return false
          const screen = await ecranIndrumare(app, corectura, !!coord)
          limita.masuratLaMs = Date.now() - submittedAt
          limita.elementVazut = screen.bule > 0 || screen.coadaVizibila || screen.phases.length > 0
          limita.blocat = screen.blocat
          return true
        }, { timeout: 40_000, intervals: [100, 250, 500] }).toBe(true).catch(() => undefined)
        let seen = await observaIndrumarea(app, w, runId, corectura, !!coord)
        let coadaVazuta = seen.coadaVizibila
        await expect.poll(async () => {
          seen = await observaIndrumarea(app, w, runId, corectura, !!coord)
          coadaVazuta ||= seen.coadaVizibila
          if (seen.tureInPlus > 1) return true
          // Se așteaptă și turele pe care CLI-ul agentului le pornește singur (comanda din fundal s-a încheiat):
          // pe installerul 1.1.75 efectul a fost citit cât agentul încă aștepta, apoi proba a închis aplicația.
          return seen.stare === 'finished' && !seen.inLucru && await matches() > 0 && seen.bule === 1 && !seen.blocat
            && (mod === 'live' || seen.livrareCorelata)
        }, { timeout: 90_000 + pauza * 2000, intervals: [100, 250, 500] }).toBe(true).catch(() => undefined)
        await deadline
        seen = await observaIndrumarea(app, w, runId, corectura, !!coord)
        coadaVazuta ||= seen.coadaVizibila
        const efecte = await matches()
        const same = seen.stare === 'finished' && seen.tureInPlus === 0 && efecte === 1
        // Corectura livrată ca tură următoare (tura agentului se încheiase deja): ce a scris agentul înainte de
        // ea ține de el. Efectul cerut e linia corecturii, o singură dată.
        const efectExact = mod === 'live' && seen.tureInPlus === 1 ? efecte === 1 : efectIndrumare(await body(second), cod, mod)
        const observation: Parameters<typeof verdictIndrumare>[0] = { ...seen, mod, coadaVazuta, efecte, efectExact, efectInTuraInitiala: same, salvat: true, limita }
        const v = verdictIndrumare(observation)
        info.annotations.push({ type: 'indrumare', description: JSON.stringify({ runId, ...observation, ...v, durataMs: Date.now() - submittedAt }) })
        if (!v.ok) throw Error(v.fel)
        return observation
      })
      await pas(info, app, 'Redeschizi firul', 'Corectura și efectul rămân o singură dată', async () => {
        await app.restart()
        await enterGuest(app)
        await openConversation(app, w)
        const dupa = await observaIndrumarea(app, w, runId, corectura, !!coord)
        const efecte = await matches()
        const efectExact = mod === 'live' && dupa.tureInPlus === 1 ? efecte === 1 : efectIndrumare(await body(second), cod, mod)
        const v = verdictIndrumare({ ...observation, ...dupa, efecte, efectExact, salvat: dupa.bule === 1 && efecte === observation.efecte })
        info.annotations.push({ type: 'indrumare-salvata', description: JSON.stringify({ runId, dupa, efecte, ...v }) })
        if (!v.ok) throw Error(v.fel)
      })
    } finally {
      await app.stop()
    }
  })
}
