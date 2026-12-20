// Pentru prima versiune intermediară de după 1.1.75 (DELETE-CLI-COPIES-24n): după Delete chat dispare și copia pe
// care o ține Codex în casele aplicației, dar numai ce e al chatului șters și numai ce a pornit Codevalanche.
// Drumul nu consumă nicio tură de agent: fișierele sunt puse dinainte în profilul de test, în forma lor reală
// (sesiunea Codex cu prima linie „session_meta” și harta aplicației `codex-threads.json`), cu aplicația închisă.
// La pornire, curățenia pentru chaturile șterse mai demult (după 60 s) trebuie să ia un singur fișier din trei:
//   T1  sesiunea chatului șters, pornită de Codevalanche            → dispare
//   T2  aceeași sesiune e înregistrată și la un chat viu            → rămâne
//   T3  sesiune a chatului șters, dar pornită de alt program         → rămâne
// Partea Claude (transcriptul din folderul de configurare al lui Claude) NU e verificată aici: drumul rulează cu
// logarea Claude a omului și nu scrie niciodată în folderul lui `~/.claude`. Rămâne notată „nerulat” până când
// drumurile au un folder Claude al lor. Rândurile din bazele sqlite ale lui Codex sunt acoperite de testele native.
// Pe o versiune fără DELETE-CLI-COPIES drumul e roșu prin construcție (T1 rămâne).
import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { scan, scanInchis } from '../lib/urme-pe-disc.ts'
import { api, enterGuest, ownedPath } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

const SWEEP_WAIT_MS = Number(process.env.DRUM32_ASTEPTARE_MS || 100_000)
const MAP_FORMAT = 'codevalanche.desktop.codex_threads.v2'

test('După Delete chat dispare copia Codex a chatului șters, iar vecinii rămân (fișiere puse dinainte)', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const app = await StachetaApp.launch()
  const stamp = Date.now().toString(36)
  const word = (label: string) => `${label}QUARTZ${stamp.toUpperCase()}`
  const threads = { sters: randomUUID(), impartit: randomUUID(), altProgram: randomUUID() }
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const setup = await pas(info, app, 'Ai un proiect cu două chaturi și ștergi unul', 'Chatul șters nu mai e în listă, celălalt rămâne', async () => {
      const rootDir = path.join(path.resolve(app.profileRoot, 'live/projects'), `copii-${stamp}`)
      mkdirSync(rootDir, { recursive: true })
      writeFileSync(path.join(rootDir, 'README.md'), '# Proba copii\n')
      await ownedPath(app, rootDir)
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: `Proba copii ${stamp}`, rootDir, startRequestId: `csr_drum32_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const route = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
      const make = async (title: string) => (await api(app, route + '/conversations', 'POST', { title })).conversation.id as string
      const sters = await make(`De sters ${stamp}`), viu = await make(`Ramane ${stamp}`)
      expect((await api(app, `${route}/conversations/${encodeURIComponent(sters)}`, 'DELETE')).ok).not.toBe(false)
      const left = (await api(app, route + '/conversations?archived=include')).conversations.map((row: { id: string }) => row.id)
      expect(left).not.toContain(sters)
      expect(left).toContain(viu)
      return { workspaceId: workspace.id as string, sters, viu }
    })
    const profile = path.join(path.resolve(app.profileRoot), 'live')
    const mapFile = path.join(profile, 'codex-threads.json')
    const home = path.join(profile, 'providers', 'codex-subscription')
    const rollout = (thread: string) => path.join(home, 'sessions', '2026', '11', '24', `rollout-2026-11-24T10-00-00-${thread}.jsonl`)
    await pas(info, app, 'Închizi aplicația; pe disc sunt trei sesiuni Codex', 'Fișierele și harta aplicației sunt în profilul de test', async () => {
      await app.stop()
      const plant = (thread: string, originator: string, text: string) => {
        mkdirSync(path.dirname(rollout(thread)), { recursive: true })
        const head = { timestamp: '2026-11-24T10:00:00.000Z', type: 'session_meta', payload: { id: thread, originator, cwd: 'C:/repo' } }
        writeFileSync(rollout(thread), `${JSON.stringify(head)}\n${JSON.stringify({ type: 'response_item', text })}\n`)
      }
      plant(threads.sters, 'codevalanche', word('STERS'))
      plant(threads.impartit, 'codevalanche', word('IMPARTIT'))
      plant(threads.altProgram, 'codex_cli', word('ALTPROGRAM'))
      const row = (conversationId: string, threadId: string) => ({ workspaceId: setup.workspaceId, conversationId, threadId, binding: null, updatedAt: '2026-11-24T10:00:00.000Z' })
      const existing = existsSync(mapFile) ? JSON.parse(readFileSync(mapFile, 'utf8').replace(/^\uFEFF/u, '')) as { format?: string; records?: unknown[] } : null
      const records = [...(existing?.records ?? []), row(setup.sters, threads.sters), row(setup.sters, threads.impartit), row(setup.viu, threads.impartit), row(setup.sters, threads.altProgram)]
      writeFileSync(mapFile, JSON.stringify({ ...(existing ?? {}), format: existing?.format ?? MAP_FORMAT, records }))
      info.annotations.push({ type: 'copii-puse', description: JSON.stringify({ home: path.relative(app.profileRoot, home), formatHarta: existing?.format ?? MAP_FORMAT, randuriInainte: existing?.records?.length ?? 0, threads }) })
      info.annotations.push({ type: 'nerulat', description: JSON.stringify({ pas: 'transcriptul Claude al chatului șters dispare', motiv: 'drumul rulează cu logarea Claude a omului și nu scrie în folderul lui ~/.claude; cere un folder Claude al drumurilor' }) })
      for (const thread of Object.values(threads)) expect(existsSync(rollout(thread))).toBe(true)
    })
    await pas(info, app, 'Pornești aplicația și urmărești harta sesiunilor Codex', 'Curățenia de la pornire trece peste chaturile șterse mai demult', async () => {
      await app.restart()
      await enterGuest(app)
      await expect(() => {
        const map = JSON.parse(readFileSync(mapFile, 'utf8'))
        expect(map.format).toBe(MAP_FORMAT)
        expect(map.records).toContainEqual(expect.objectContaining({
          workspaceId: setup.workspaceId, conversationId: setup.viu, threadId: threads.impartit,
        }))
        // The start sweep (60 s after the start) removes the session file Codevalanche started for the
        // deleted chat. The map keeps that chat's rows while one of its threads stays on disk by rule
        // (here the session another program started): `cli_copies` test
        // a_codex_session_codevalanche_did_not_start_is_left_whole. The disk is checked whole below.
        expect(existsSync(rollout(threads.sters))).toBe(false)
      }).toPass({ timeout: Math.max(1, SWEEP_WAIT_MS), intervals: [250, 1000] })
    })
    await pas(info, app, 'Închizi aplicația și te uiți pe disc', 'A dispărut doar sesiunea chatului șters pornită de Codevalanche; celelalte două sunt întregi', async () => {
      await app.stop()
      const are = (thread: string, text: string) => existsSync(rollout(thread)) && readFileSync(rollout(thread), 'utf8').includes(text)
      const sters = await scanInchis([profile], word('STERS'))
      const observation = {
        sesiuneaChatuluiSters: existsSync(rollout(threads.sters)),
        cuvantulEiIn: sters.gasit.map(file => path.relative(app.profileRoot, file)),
        necitite: sters.necitite.length,
        impartitaCuChatViu: are(threads.impartit, word('IMPARTIT')),
        pornitaDeAltProgram: are(threads.altProgram, word('ALTPROGRAM')),
      }
      info.annotations.push({ type: 'copii-dupa', description: JSON.stringify(observation) })
      expect(observation.necitite, 'pe profilul închis se citește tot').toBe(0)
      expect(observation.impartitaCuChatViu, 'sesiunea înregistrată și la un chat viu rămâne întreagă').toBe(true)
      expect(observation.pornitaDeAltProgram, 'sesiunea pornită de alt program rămâne întreagă').toBe(true)
      expect(observation.sesiuneaChatuluiSters, 'sesiunea Codex a chatului șters a dispărut').toBe(false)
      expect(observation.cuvantulEiIn, 'cuvântul ei nu mai e nicăieri în profil').toEqual([])
    })
  } finally { await app.stop().catch(() => undefined) }
})
