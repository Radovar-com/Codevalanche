// Treapta 1, pasul 4: cardul și firul pot arăta Working după Stop sau Error după un final bun.
import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { agentDelegat, observaStarea, pregatesteCoordonator, turaDelegata } from '../lib/adevar.ts'
import { verdictStare, type StareMartor } from '../lib/adevar-verdict.ts'
import { enterGuest, seedBaseline, ids, openConversation, ownedPath, readRun, selectPermission, send, type BaselineProject, history } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

for (const outcome of ['stopped', 'finished'] as const) {
  test(`D20 ${outcome} verifică acordul dintre card și fir (Claude)`, async ({}, info) => {
    test.setTimeout(15 * 60_000)
    const app = await StachetaApp.launch()
    // Cererile către agent sunt de lucru obișnuit: un jurnal care primește rândul „ok” o dată pe secundă și un
    // răspuns de o linie la sfârșit. Variantele cu coduri (STARE_…_PORNIT, …_GATA) au fost refuzate de Haiku ca
    // suspecte, o dată din șase pe 1.1.76.5 („token strings… covert channels”), și proba nu mai ajungea la Stop.
    const marker = 'ok'
    const filename = `uptime-${Date.now().toString(36)}.log`
    const final = 'Uptime log finished.'
    try {
      const coord = await pas(info, app, 'Deschizi Coordonatorul', 'Proiectul de probă se deschide', async () => {
        await seedBaseline(app, false)
        return pregatesteCoordonator(app)
      })
      // Coordonatorul nu poate porni un agent cu „Întreabă înainte”: unealta lui de pornire nu are un câmp de
      // permisiune, iar agentul moștenește permisiunea proiectului (pe 1.1.75 a pornit cu acces complet, deci
      // niciun card de aprobare nu avea cum să apară; varianta „stopped” nu a trecut în nicio campanie). Pentru
      // „stopped” agentul primește întâi o sarcină de o linie, apoi omul pune „Întreabă înainte” în firul
      // agentului și îi dă de acolo sarcina lungă. Aprobarea vine de la o scriere în .vscode, pe care Claude o
      // întreabă la oricine.
      const sarcinaLunga = `one shell command that appends the line ${marker} to the file ${filename} in this folder once per second for ${outcome === 'stopped' ? 120 : 20} seconds, so I can watch the log grow. If you are asked to approve the command, wait for me. When the command has finished, reply with exactly this one line: ${final}`
      const sarcinaCuAprobare = `Thanks. Here is the task. First add a small editor note: use the Write tool once to create the file .vscode/uptime-note.txt with the text "uptime check"; if you are asked to approve it, wait for me. Then run ${sarcinaLunga}`
      const { workspace: w, worktreePath } = await pas(info, app, 'Pornești un agent Haiku', 'Agentul are un fir propriu', () =>
        agentDelegat(app, coord, `Start exactly one Claude Haiku agent now, working directly in the project folder. Do not do its work. Give it this task verbatim: "${outcome === 'stopped' ? 'Please reply with one short line saying you are ready, then wait: the project owner will write the task to you in this conversation.' : `Please run ${sarcinaLunga}`}" Grant the agent full access.`))
      const locate = async (workspace: BaselineProject, runId: string | null, asteptat: StareMartor, start: number) => {
        let last = await observaStarea(app, workspace, runId, final)
        let durataMs = Date.now() - start
        await expect.poll(async () => {
          last = await observaStarea(app, workspace, runId, final)
          durataMs = Date.now() - start
          const verdict = verdictStare({ ...last, asteptat, durataMs })
          return verdict.ok || ['terminat-natural', 'tura-esuata'].includes(verdict.fel)
        }, { timeout: 30_000, intervals: [100, 250, 500] }).toBe(true).catch(() => undefined)
        const verdict = verdictStare({ ...last, asteptat, durataMs })
        info.annotations.push({ type: 'stare-agent', description: JSON.stringify({ runId, asteptat, ...last, ...verdict }) })
        return verdict
      }
      let queueEvidence: ReturnType<typeof verdictStare> | undefined
      let coadaVazuta = { agent: false, ecran: false, inUrmaMs: 0 }
      const runId = await pas(info, app, 'Deschizi firul agentului', 'Identitatea firului și a turei coincid', async () => {
        await openConversation(app, w)
        // Martorul de coadă citește cel mult 6 s, cu tura agentului de îndată ce există. Patru feluri de a ieși:
        //  - ecranul și agentul spun amândoi „la coadă”: verde;
        //  - ecranul spune „la coadă” cât agentul încă nu are nicio tură: e chiar coada (nimic n-a pornit), verde, notat;
        //  - ecranul mai spune „la coadă” după ce tura rulează deja: cardul e în urmă. Până la 2 s se notează cu
        //    milisecundele și trece; peste 2 s e roșu (1.1.75 R7: ~2 s; 1.1.76.2: cardul a trecut la „în lucru” la timp);
        //  - nici ecranul, nici agentul nu au spus vreodată „la coadă”: coada n-a existat, pasul e notat „nerulat”.
        // Varianta veche citea 3 s și dădea „nedovedit” ori de câte ori cardul arăta „la coadă” înaintea primei ture.
        const queueStart = Date.now()
        let coadaPeEcran = false, coadaLaAgent = false, inUrmaDin: number | null = null, inUrmaMs = 0
        do {
          const tura = (await history(app, w))[0]?.runId ?? null
          const queued = await observaStarea(app, w, tura, final)
          const laCoadaAgent = queued.agent === 'queued'
          const laCoadaEcran = Object.values(queued.ecran).includes('queued')
          coadaLaAgent ||= laCoadaAgent
          coadaPeEcran ||= laCoadaEcran
          const verdict = verdictStare({ ...queued, asteptat: 'queued', durataMs: Date.now() - queueStart })
          if (laCoadaAgent || !queueEvidence) queueEvidence = verdict
          info.annotations.push({ type: 'stare-agent-coada', description: JSON.stringify({ conversationId: w.conversationId, runId: tura, laMs: Date.now() - queueStart, ...queued, ...verdict }) })
          if (laCoadaAgent && queueEvidence.ok) break
          const agentPornit = !laCoadaAgent && queued.agent !== 'unknown'
          if (agentPornit && laCoadaEcran) { inUrmaDin ??= Date.now(); inUrmaMs = Date.now() - inUrmaDin }
          if (agentPornit && !laCoadaEcran) break
          await app.page.waitForTimeout(200)
        } while (Date.now() - queueStart < 6000)
        coadaVazuta = { agent: coadaLaAgent, ecran: coadaPeEcran, inUrmaMs }
        let run = await turaDelegata(app, w)
        if (outcome === 'stopped') {
          await expect.poll(async () => (await readRun(app, run)).state?.status, { timeout: 120_000, intervals: [500, 1000] }).toBe('finished')
          await selectPermission(app, 'claude-code', 'ask')
          run = await send(app, w, sarcinaCuAprobare)
          let gate = ''
          await expect.poll(async () => {
            const state = (await readRun(app, run)).state
            gate = state?.pendingApprovalIds.length === 1 ? state.pendingApprovalIds[0]! : ''
            return state?.status === 'waiting_approval' && gate.length > 0
          }, { timeout: 120_000, intervals: [250, 500] }).toBe(true)
          const v = await locate(w, run, 'approval', Date.now())
          if (!v.ok) throw Error(v.fel)
          await app.page.getByTestId(ids.approvalAllow).click()
        }
        return run
      })
      const file = await ownedPath(app, path.join(worktreePath ?? w.rootDir, filename))
      const count = async () => (await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      })).split(/\r?\n/u).filter(line => line === marker).length
      await pas(info, app, 'Urmărești activitatea reală', 'Cardul și firul arată agentul în lucru', async () => {
        // Pe un calculator ale cărui setări Claude nu permit comenzile, în „Întreabă înainte” vine și o a doua
        // cerere, pentru comanda de shell: omul o aprobă și pe aceea.
        await expect.poll(async () => {
          const card = app.page.getByTestId(ids.approvalAllow).filter({ visible: true })
          if (await count() < 2 && await card.count() === 1) await card.click().catch(() => undefined)
          return count()
        }, { timeout: 120_000, intervals: [500, 1000] }).toBeGreaterThanOrEqual(2)
        const v = await locate(w, runId, 'running', Date.now())
        if (!v.ok) throw Error(v.fel)
      })
      await pas(info, app, outcome === 'stopped' ? 'Apeși Stop' : 'Lași agentul să termine',
        outcome === 'stopped' ? 'Agentul se oprește înainte de final' : 'Agentul termină cu succes', async () => {
          const start = Date.now()
          if (outcome === 'stopped') {
            if ((await readRun(app, runId)).state?.status === 'finished') throw Error('terminat-natural')
            await app.page.getByTestId(ids.stop).click()
          }
          let terminalAt: number | null = null
          let terminalStatus: string | undefined
          await expect.poll(async () => {
            terminalStatus = (await readRun(app, runId)).state?.status
            if (!['finished', 'failed', 'cancelled', 'interrupted'].includes(terminalStatus ?? '')) return false
            terminalAt = Date.now()
            return true
          }, { timeout: outcome === 'stopped' ? 30_000 : 120_000, intervals: [100, 250, 500] }).toBe(true).catch(() => undefined)
          info.annotations.push({ type: 'stare-agent-tranzitie', description: JSON.stringify({
            runId, terminalStatus, asteptareNativaMs: terminalAt === null ? null : terminalAt - start,
          }) })
          if (terminalAt === null) throw Error('nedovedit: starea nativă nu a devenit terminală')
          const v = await locate(w, runId, outcome, terminalAt)
          if (!v.ok) throw Error(v.fel)
          const before = await count()
          if (outcome === 'stopped') {
            const until = Date.now() + 15_000
            await expect.poll(async () => {
              if (await count() !== before) throw Error('inca-scrie')
              return Date.now() >= until
            }, { timeout: 18_000, intervals: [250, 500] }).toBe(true)
          }
          expect(before).toBeGreaterThanOrEqual(2)
        })
      await pas(info, app, 'Închizi și redeschizi', 'Ultima stare este păstrată în același fir', async () => {
        const before = await observaStarea(app, w, runId, final)
        await app.restart()
        await enterGuest(app)
        await openConversation(app, w)
        // După repornire cardul din listă și cel din Tasks își iau starea agentului din instantaneul Coordonatorului;
        // până sosește, harta e goală și cardul spune „idle”. Proba așteaptă instantaneul, cu o limită, și notează
        // cât a durat și cât timp s-a văzut starea greșită: o stare greșită ținută mult e și ea de știut. Dacă
        // lista și Tasks nu ajung la aceeași stare ca firul și agentul până la limită, e un roșu al aplicației.
        const LIMITA_MS = 30_000
        const reopened = Date.now()
        let after = await observaStarea(app, w, runId, final)
        const salvat = () => verdictStare({ ...before, asteptat: outcome, durataMs: 0, salvat: { ...after.ecran, agent: after.agent } })
        let primaCitireGresita: string | null = null, gresitPanaLaMs = 0
        await expect.poll(async () => {
          after = await observaStarea(app, w, runId, final)
          const ok = salvat().ok
          if (!ok) { primaCitireGresita ??= JSON.stringify(after.brut); gresitPanaLaMs = Date.now() - reopened }
          return ok
        }, { timeout: LIMITA_MS, intervals: [250, 500, 1000] }).toBe(true).catch(() => undefined)
        const v = { ...salvat(), acordDupaMs: Date.now() - reopened, stareGresitaVazutaMs: gresitPanaLaMs, primaCitireGresita, limitaMs: LIMITA_MS }
        info.annotations.push({ type: 'stare-agent-salvata', description: JSON.stringify({ runId, before, after, ...v }) })
        if (!v.ok) throw Error(v.fel)
      })
      await pas(info, app, 'Verifici și martorul de coadă', 'Coada este observată separat și înregistrată nativ', async () => {
        if (queueEvidence?.ok) return
        if (!coadaVazuta.agent && !coadaVazuta.ecran) {
          info.annotations.push({ type: 'nerulat', description: JSON.stringify({ pas: 'martorul de coadă', motiv: 'în 6 s de la deschidere nici ecranul, nici agentul nu au arătat „la coadă”: agentul a pornit direct' }) })
          return
        }
        if (!coadaVazuta.agent && coadaVazuta.inUrmaMs <= 2000) {
          info.annotations.push({ type: 'coada-pe-ecran', description: JSON.stringify({ ecranInUrmaMs: coadaVazuta.inUrmaMs, pragMs: 2000, nota: coadaVazuta.inUrmaMs === 0 ? 'cardul a arătat „la coadă” doar cât agentul nu avea încă nicio tură' : 'cardul a mai arătat „la coadă” după ce tura rula; sub prag, notat' }) })
          return
        }
        if (!coadaVazuta.agent) throw Error(`card-in-urma · cardul a spus „la coadă” cel puțin ${coadaVazuta.inUrmaMs} ms după ce tura rula deja`)
        throw Error(queueEvidence?.fel ?? 'nedovedit')
      })
    } finally {
      await app.stop()
    }
  })
}
