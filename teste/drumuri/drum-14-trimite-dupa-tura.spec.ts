import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { turnPrompt, api, composerInput, enterGuest, history, ownedPath, openConversation, readRun, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { aduPeEcran, observatiePrimire, trimiteSiObserva, verdictTrimitere } from '../lib/adevar.ts'
import { turnBelongsTo } from '../lib/adevar-verdict.ts'
import { pas } from './pas.ts'

// Drumul 14 (24 nov 2026): pe 1.1.74.15 un mesaj trimis Coordonatorului imediat după tura lui a rămas în
// căsuță, fără nicio tură (drum-12 rularea b). Aici repetăm de 5 ori: Coordonatorul pornește un agent,
// tura lui se încheie, trimiți imediat un mesaj. Fiecare mesaj trebuie să plece o singură dată.
// 24 nov (strategia de testare): fiecare rundă e judecată de proba de adevăr (ecran, agent, salvat). O rundă
// picată e ROȘIE în raport, cu captura făcută înainte ca testul să golească, de mână, căsuța; pe 1.1.74.17
// runda 4 apărea „trecut” și poza ei arăta căsuța deja golită. La final închizi și redeschizi aplicația:
// fiecare mesaj trimis se vede exact o dată.
const RUNNING = new Set(['running', 'pending', 'waiting_approval', 'waiting_user_input'])
const ROUNDS = Number(process.env.DRUM14_RUNDE || 5)

test('Mesajul trimis imediat după tura Coordonatorului pleacă (Claude)', async ({}, info) => {
  test.setTimeout(90 * 60_000)
  expect(Number.isInteger(ROUNDS) && ROUNDS > 0, 'numărul de runde trebuie să fie pozitiv').toBe(true)
  const app = await StachetaApp.launch()
  const stamp = Date.now().toString(36)
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const coord = await pas(info, app, 'Deschizi Coordonatorul unui proiect nou', 'Conversația Coordonatorului se deschide', async () => {
      const rootDir = path.join(path.resolve(app.profileRoot, 'live/projects'), `trimite-${stamp}`)
      mkdirSync(rootDir, { recursive: true })
      writeFileSync(path.join(rootDir, 'README.md'), '# Proba trimite\n')
      for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Proba', '-c', 'user.email=proba@local', 'commit', '-q', '-m', 'start']]) execFileSync('git', args, { cwd: rootDir })
      await ownedPath(app, rootDir)
      const name = `Proba trimite ${stamp}`
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name, rootDir, startRequestId: `csr_drum14_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
      const conversationId = (await api(app, wroute + '/conversations', 'POST', { coordinator: true })).conversation.id as string
      await api(app, wroute + '/projects', 'POST', { action: 'open_coordinator', conversationId })
      const w = { id: workspace.id as string, name, rootDir, conversationId, key: 'trimite' } as unknown as BaselineProject
      await openConversation(app, w)
      await selectPermission(app, 'claude-code', 'full')
      return w
    })
    const idle = async () => {
      const all = await history(app, coord); const rows = [...all.slice(0, 3), ...all.slice(-3)]
      for (const row of rows) if (RUNNING.has(String((await readRun(app, row.runId)).state?.status))) return false
      return true
    }
    const finish = async (runId: string) => {
      await expect.poll(async () => String((await readRun(app, runId)).state?.status), { timeout: 300_000, intervals: [1000] }).toMatch(/^(finished|failed|cancelled|interrupted)$/)
      expect((await readRun(app, runId)).state?.status, 'tura urmărită trebuie să se fi terminat cu succes').toBe('finished')
    }
    const results: { round: number; ok: boolean; fel: string; text: string; detaliu?: string }[] = []
    for (let round = 1; round <= ROUNDS; round++) {
      const text = `Reply exactly PING_${round}_${stamp}. Nothing else.`
      await pas(info, app, `Runda ${round}: Coordonatorul pornește un agent, apoi trimiți imediat`, 'Al doilea mesaj pornește o tură nouă, o singură dată, se vede o singură dată, iar căsuța se golește', async () => {
        await expect.poll(idle, { timeout: 600_000, intervals: [1000] }).toBe(true)
        const first = await send(app, coord, `Start exactly one agent now, on Claude with the Haiku model, in the project folder, with this task word for word: "Run sleep 40, then reply exactly AGENT_${round}_GATA." Do not do it yourself and do not wait for it.`)
        await finish(first)
        // Imediat ce tura s-a încheiat, ca omul care citește răspunsul și scrie mai departe.
        const proba = await trimiteSiObserva(app, coord, text)
        const marker = `PING_${round}_${stamp}`
        // Cine a primit mesajul se citește după cuvintele lui, nu după „prima tură nouă”: raportul agentului
        // pornește oricând o tură a Coordonatorului, iar mesajul poate intra în ea ca Steer (24 nov, 1.1.74.18:
        // runda 2 „tura-straina” și runda 4 judecau tura raportului).
        let primire = await observatiePrimire(app, coord, text, marker)
        await expect.poll(async () => {
          primire = await observatiePrimire(app, coord, text, marker)
          return primire.primiri > 0 && !primire.inLucru
        }, { timeout: 180_000, intervals: [1000, 2000] }).toBe(true).catch(() => undefined)
        const observations = { ...proba.observatie, agent: { tureNoi: primire.primiri }, corelare: {
          martorAgent: primire.primiri === 1 && !primire.inLucru, efecte: primire.efecte, tureStraine: 0,
        } }
        const verdict = verdictTrimitere(observations)
        const fel = verdict.fel
        const correlated = { ...primire, tureNoiInConversatie: proba.runIds.length }
        results.push({ round, ok: verdict.ok, fel, text, detaliu: JSON.stringify({observations, correlated, ids: proba.runIds}) })
        info.annotations.push({ type: 'runda', description: JSON.stringify(results.at(-1)) })
        // Pasul pică aici, cât căsuța încă arată ce a văzut omul: pas() face captura înainte de curățare.
        if (!verdict.ok) throw new Error(`${fel} · ${JSON.stringify(observations)}`)
      }).catch(error => {
        const current = results.find(r => r.round === round)
        if (current) current.ok = false
        else results.push({ round, ok: false, fel: 'runda-neincheiata', text, detaliu: String(error).split('\n')[0] })
      })
      // Căsuța golită de mână DUPĂ captură, ca runda următoare să pornească curat.
      if (await composerInput(app).inputValue().catch(() => '')) await composerInput(app).fill('')
    }
    await pas(info, app, 'Închizi și redeschizi aplicația', 'Fiecare mesaj care a plecat se vede exact o dată, în aceeași conversație', async () => {
      await app.restart(); await enterGuest(app); await openConversation(app, coord)
      const lipsa: string[] = []
      // Ce a rămas salvat se citește din turele conversației, după cuvintele cu care a pornit fiecare. Raportul
      // conversației se taie la ultimele intrări: cu 20 de runde (candidatul A) era trunchiat și proba pica aici.
      const cuvinte = await Promise.all((await history(app, coord)).map(async row => turnPrompt(await readRun(app, row.runId))))
      // Firul lung desenează doar ultimele mesaje: se urcă în fir ca un om, de la runda cea mai nouă spre prima.
      // Un mesaj salvat care nu poate fi adus pe ecran nici după ce firul a fost urcat până sus e al aplicației.
      for (const r of [...results].reverse()) {
        const urcat = await aduPeEcran(app, r.text)
        const visible = urcat.visible
        const saved = cuvinte.filter(words => turnBelongsTo(words, r.text) === 'this').length
        info.annotations.push({type:'revenire-runda', description: JSON.stringify({round:r.round, visible, saved, urcat: urcat.capat, pasi: urcat.pasi, pliate: urcat.pliate})})
        if (r.ok && (saved !== 1 || visible !== 1)) {
          r.ok = false
          r.fel = saved !== 1 ? 'transcript-dupa-repornire' : visible > 1 ? 'salvat-vizibilitate-diferita' : `salvat-dar-de-negasit-pe-ecran-${urcat.capat}`
          lipsa.push(`runda ${r.round}: ${visible} în vedere (firul urcat: ${urcat.capat}, ${urcat.pasi} pași), ${saved} în transcript`)
        }
      }
      if (lipsa.length) throw new Error(lipsa.join(' · '))
    })
    expect(results).toHaveLength(ROUNDS)
    expect(results.filter(r => !r.ok).map(r => `runda ${r.round}: ${r.fel}`), 'fiecare mesaj trimis după tura Coordonatorului pleacă o dată, se vede o dată și rămâne după redeschidere').toEqual([])
  } finally { await app.stop() }
})
