// Treapta 2 (candidatul B): „Remove project” și ștergerea unui chat din Arhivă nu lasă nimic în urmă în profilul
// aplicației, iar un alt proiect, cu chatul lui, rămâne întreg. Aceleași cereri pe care le trimite interfața
// (DELETE pe proiect; chat arhivat, apoi DELETE pe chat). Folderul proiectului și codul omului nu se ating.
// Căutarea hotărâtoare se face pe profilul închis, fără fișiere sărite, la două minute după ștergere.
import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { scan, scanInchis } from '../lib/urme-pe-disc.ts'
import { api, enterGuest, finish, history, ownedPath, openConversation, response, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

const WAIT_AFTER_DELETE_MS = Number(process.env.DRUM31_ASTEPTARE_MS || 120_000)

for (const cale of ['remove-project', 'archive-delete'] as const) {
  test(`D31 ${cale}: nu rămâne nimic în profil, iar celălalt proiect e întreg (Claude)`, async ({}, info) => {
    test.setTimeout(30 * 60_000)
    const app = await StachetaApp.launch()
    const stamp = Date.now().toString(36)
    const gone = `SCOSQUARTZ${stamp.toUpperCase()}`
    const kept = `VECINQUARTZ${stamp.toUpperCase()}`
    try {
      await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
      const make = async (label: string) => {
        const rootDir = path.join(path.resolve(app.profileRoot, 'live/projects'), `${label}-${stamp}`)
        mkdirSync(rootDir, { recursive: true })
        writeFileSync(path.join(rootDir, 'README.md'), `# ${label}\n`)
        for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Proba', '-c', 'user.email=proba@local', 'commit', '-q', '-m', 'start']]) execFileSync('git', args, { cwd: rootDir })
        await ownedPath(app, rootDir)
        const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
          name: `Proba ${label} ${stamp}`, rootDir, startRequestId: `csr_drum31_${cale}_${label}_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
        })).workspace
        const route = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
        const conversationId = (await api(app, route + '/conversations', 'POST', { title: `Chat ${label} ${stamp}` })).conversation.id as string
        return { route, w: { id: workspace.id as string, name: workspace.name, rootDir, conversationId, key: label } as unknown as BaselineProject }
      }
      const setup = await pas(info, app, 'Ai două proiecte, fiecare cu un chat', 'Amândouă există', async () => ({ scos: await make('scos'), vecin: await make('vecin') }))
      const talk = async (w: BaselineProject, word: string) => {
        await openConversation(app, w)
        await selectPermission(app, 'claude-code', 'full')
        const runId = await send(app, w, `Reply exactly ${word} and nothing else.`)
        await finish(app, runId, 'claude-code')
        return runId
      }
      const vecinRun = await pas(info, app, 'Scrii în chatul proiectului care rămâne', 'Agentul răspunde cu cuvântul lui', () => talk(setup.vecin.w, kept))
      await pas(info, app, 'Scrii în chatul care va fi scos', 'Agentul răspunde cu cuvântul lui, iar cuvântul e salvat în profil', async () => {
        await talk(setup.scos.w, gone)
        // Se rămâne pe proiectul vecin: omul scoate un proiect din listă, nu pe cel în care lucrează.
        await openConversation(app, setup.vecin.w)
        expect(scan([app.profileRoot], gone).gasit.length, 'cuvântul e în profil înainte').toBeGreaterThan(0)
      })
      await pas(info, app, cale === 'remove-project' ? 'Scoți proiectul (Remove project)' : 'Arhivezi chatul și îl ștergi din Arhivă', 'Cererea e acceptată', async () => {
        if (cale === 'remove-project') {
          // Ca în Drumul 5: scoaterea poate fi refuzată cât o tură a proiectului încă se încheie.
          // Refuzul se păstrează cu tot cu motiv: codul și corpul răspunsului, turele acestui proiect și ce mai
          // ține aplicația „în lucru”. Fără ele un 409 nu spune dacă e o tură agățată sau agentul ținut pornit.
          const refuzuri: Array<{ laSecunda: number; status: number; corp: unknown }> = []
          const start = Date.now()
          try {
            await expect.poll(async () => {
              const answer = await response(app, setup.scos.route, 'DELETE')
              const last = refuzuri.at(-1)
              if (answer.status !== 200 && (!last || last.status !== answer.status || JSON.stringify(last.corp) !== JSON.stringify(answer.data))) refuzuri.push({ laSecunda: Math.round((Date.now() - start) / 1000), status: answer.status, corp: answer.data })
              return answer.status
            }, { timeout: 120_000, intervals: [1000, 2000] }).toBe(200)
          } catch (cause) {
            const runs = ((await response(app, '/api/codevalanche-desktop/agent/runs')).data as { runs?: Array<Record<string, unknown>> })?.runs ?? []
            const aleProiectului = runs.filter(run => run.workspaceId === setup.scos.w.id || (run.workspace as { id?: string } | undefined)?.id === setup.scos.w.id)
              .map(run => ({ runId: run.runId, status: run.status, endedAt: run.endedAt ?? run.completedAt ?? null }))
            const inLucru = JSON.stringify((await response(app, '/api/codevalanche-desktop/agent/running')).data).slice(0, 1500)
            const dovada = { refuzuri, tureAleProiectului: aleProiectului, tureInTotal: runs.length, inLucru }
            info.annotations.push({ type: 'refuz-stergere', description: JSON.stringify(dovada) })
            throw new Error('Scoaterea proiectului a fost refuzată 120 s: ' + JSON.stringify(dovada), { cause })
          }
          info.annotations.push({ type: 'refuz-stergere', description: JSON.stringify({ refuzuri, acceptatDupaSecunde: Math.round((Date.now() - start) / 1000) }) })
          expect((await api(app, '/api/codevalanche/workspaces')).workspaces.map((row: { id: string }) => row.id), 'proiectul nu mai e în listă').not.toContain(setup.scos.w.id)
        } else {
          const chat = `${setup.scos.route}/conversations/${encodeURIComponent(setup.scos.w.conversationId)}`
          await api(app, chat, 'PATCH', { archived: true })
          const answer = await api(app, chat, 'DELETE')
          expect(answer.ok).not.toBe(false)
          expect((await api(app, setup.scos.route + '/conversations?archived=include')).conversations.map((row: { id: string }) => row.id), 'chatul nu mai e nici în Arhivă').not.toContain(setup.scos.w.conversationId)
        }
      })
      await pas(info, app, `Aștepți ${Math.round(WAIT_AFTER_DELETE_MS / 1000)} s, apoi închizi și redeschizi`, 'Proiectul vecin, chatul lui și tura lui sunt la loc', async () => {
        await app.page.waitForTimeout(WAIT_AFTER_DELETE_MS)
        await app.restart(); await enterGuest(app)
        await openConversation(app, setup.vecin.w)
        expect((await history(app, setup.vecin.w)).map(row => row.runId), 'tura chatului vecin e în istorie').toContain(vecinRun)
        await expect(app.page.getByText(kept).first()).toBeVisible({ timeout: 30_000 })
        expect(existsSync(path.join(setup.scos.w.rootDir, 'README.md')), 'folderul proiectului și fișierele omului nu se ating').toBe(true)
      })
      await pas(info, app, 'Închizi aplicația și cauți în tot profilul închis', 'Toate fișierele se pot citi; cuvântul scos nu e în niciunul, al vecinului e încă salvat', async () => {
        await app.stop()
        const scos = await scanInchis([app.profileRoot], gone), vecin = await scanInchis([app.profileRoot], kept)
        info.annotations.push({ type: 'scanare-profil-inchis', description: JSON.stringify({
          cale, fisiereCitite: scos.citite, necitite: scos.necitite.map(f => path.relative(app.profileRoot, f)),
          cuvantScos: scos.gasit.map(f => path.relative(app.profileRoot, f)), cuvantVecinIn: vecin.gasit.length,
        }) })
        expect(scos.necitite, 'pe profilul închis se citește tot').toEqual([])
        expect(scos.gasit, 'cuvântul scos nu mai e nicăieri în profilul aplicației').toEqual([])
        expect(vecin.gasit.length, 'cuvântul vecinului e încă salvat').toBeGreaterThan(0)
      })
    } finally { await app.stop().catch(() => undefined) }
  })
}
