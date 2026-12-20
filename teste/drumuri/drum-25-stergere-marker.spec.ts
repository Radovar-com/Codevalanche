import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, finish, history, ownedPath, openConversation, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { holders } from '../lib/urme-pe-disc.ts'
import { pas } from './pas.ts'

// Drumul 25 (24 nov 2026, DELETE-ERASE-24n): „Delete chat” promite că chatul e șters din Codevalanche.
// Un cuvânt-marker trimis într-un chat nu mai apare nicăieri în profil și în proiect după ștergere,
// iar alt chat și istoria lui rămân la locul lor, și după repornire.
// Runda 2 a ștergerii: dispare și ciorna netrimisă a chatului (composerDrafts din
// <proiect>/.creator/studio-ui-state.json) și folderul lui din claude-local-sessions. Un al doilea cuvânt e scris
// în căsuță și NU e trimis; chatul rămâne deschis pe ecran când e șters, ca o salvare târzie a căsuței, care ar
// pune ciorna la loc, să fie prinsă.
const WAIT_AFTER_DELETE_MS = Number(process.env.DRUM25_ASTEPTARE_MS || 90_000)

test('Chatul șters nu mai lasă cuvântul-marker nicăieri (Claude)', async ({}, info) => {
  test.setTimeout(30 * 60_000)
  const app = await StachetaApp.launch()
  const stamp = Date.now().toString(36)
  const gone = `ZEBRAQUARTZ${stamp.toUpperCase()}`
  const kept = `PASTRATQUARTZ${stamp.toUpperCase()}`
  const draft = `CIORNAQUARTZ${stamp.toUpperCase()}`
  const other = `ALTQUARTZ${stamp.toUpperCase()}`
  const isUiState = (file: string) => path.basename(file) === 'studio-ui-state.json'
  // Folderele de sesiune Claude ale aplicației (claude-local-sessions/<sha>) care țin un cuvânt.
  const sessionFolders = (files: string[]) => [...new Set(files.flatMap(file => {
    const parts = path.resolve(file).split(path.sep)
    const at = parts.lastIndexOf('claude-local-sessions')
    return at >= 0 && parts.length > at + 2 ? [parts.slice(0, at + 2).join(path.sep)] : []
  }))]
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const setup = await pas(info, app, 'Deschizi un proiect cu două chaturi', 'Ambele chaturi există', async () => {
      const rootDir = path.join(path.resolve(app.profileRoot, 'live/projects'), `stergere-${stamp}`)
      mkdirSync(rootDir, { recursive: true })
      writeFileSync(path.join(rootDir, 'README.md'), '# Proba stergere\n')
      for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Proba', '-c', 'user.email=proba@local', 'commit', '-q', '-m', 'start']]) execFileSync('git', args, { cwd: rootDir })
      await ownedPath(app, rootDir)
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: `Proba stergere ${stamp}`, rootDir, startRequestId: `csr_drum25_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
      const make = async (title: string) => (await api(app, wroute + '/conversations', 'POST', { title })).conversation.id as string
      const doomed = { id: workspace.id as string, name: workspace.name, rootDir, conversationId: await make(`De sters ${stamp}`), key: 'stergere' } as unknown as BaselineProject
      const keeper = { ...doomed, conversationId: await make(`Ramane ${stamp}`) } as BaselineProject
      return { rootDir, wroute, doomed, keeper }
    })
    const talk = async (w: BaselineProject, marker: string) => {
      await openConversation(app, w)
      await selectPermission(app, 'claude-code', 'full')
      const runId = await send(app, w, `Reply exactly ${marker} and nothing else.`)
      await finish(app, runId, 'claude-code')
      return runId
    }
    const keptRun = await pas(info, app, 'Scrii în chatul care rămâne', 'Agentul răspunde cu markerul păstrat', () => talk(setup.keeper, kept))
    await pas(info, app, 'Scrii cuvântul-marker în chatul de șters', 'Agentul răspunde cu markerul', () => talk(setup.doomed, gone))
    const roots = [app.profileRoot, setup.rootDir]
    await pas(info, app, 'Scrii un al doilea cuvânt în căsuță și nu-l trimiți', 'Ciorna e salvată pe disc, în starea proiectului (studio-ui-state.json)', async () => {
      await composerInput(app).fill(`Nu trimit asta: ${draft}`)
      // Fără ciorna salvată înainte, „nu se mai găsește după ștergere” n-ar dovedi nimic.
      let saved: string[] = []
      await expect.poll(() => (saved = holders(roots, draft)).length, { timeout: 45_000, intervals: [500, 1000, 2000] }).toBeGreaterThan(0)
      info.annotations.push({ type: 'ciorna-inainte', description: JSON.stringify({ fisiere: saved.map(f => path.relative(app.profileRoot, f)), inStareaProiectului: saved.some(isUiState) }) })
      await expect(composerInput(app), 'ciorna e încă în căsuță, netrimisă').toHaveValue(`Nu trimit asta: ${draft}`)
    })
    // Folderul claude-local-sessions/<sha> se creează doar când chatul rulează Claude pe un model local; pe
    // abonament nu apare. Ca ștergerea lui să fie verificată cu adevărat, drumul pune în profilul de test trei
    // asemenea foldere, în forma pe care o scrie aplicația (codevalanche-local-session.json cu identitatea
    // [proiect, chat, ...] și o sesiune care ține cuvântul): al chatului de șters, al chatului care rămâne și
    // unul al aceluiași chat din ALT proiect. Doar primul are voie să dispară.
    const planted = await pas(info, app, 'Chatul are și o sesiune Claude locală pe disc', 'Trei foldere de sesiune: al chatului de șters, al celui care rămâne, al altui proiect', async () => {
      const home = path.join(path.resolve(app.profileRoot), 'live', 'claude-local-sessions')
      const plant = (label: string, workspaceId: string, conversationId: string, word: string) => {
        const folder = path.join(home, createHash('sha256').update(`${label}-${stamp}`).digest('hex'))
        mkdirSync(path.join(folder, 'projects', 'x'), { recursive: true })
        writeFileSync(path.join(folder, 'codevalanche-local-session.json'), JSON.stringify({ version: 1, identity: [workspaceId, conversationId, 'local-model', 'http://127.0.0.1:1'] }) + '\n')
        writeFileSync(path.join(folder, 'projects', 'x', 'session.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: `Reply exactly ${word}` } }) + '\n')
        return folder
      }
      return {
        doomed: plant('doomed', setup.doomed.id, setup.doomed.conversationId, gone),
        keeper: plant('keeper', setup.keeper.id, setup.keeper.conversationId, kept),
        otherProject: plant('other', `cws_alt_${stamp}`, setup.doomed.conversationId, other),
      }
    })
    const intact = (folder: string, word: string) => existsSync(path.join(folder, 'codevalanche-local-session.json'))
      && readFileSync(path.join(folder, 'projects', 'x', 'session.jsonl'), 'utf8').includes(word)
    const bystanders = () => ({ chatulCareRamane: intact(planted.keeper, kept), acelasiChatAltProiect: intact(planted.otherProject, other) })
    const sessions = await pas(info, app, 'Înainte de ștergere markerul e salvat', 'Markerul apare în jurnalul profilului și în sesiunea Claude a chatului', async () => {
      const found = holders(roots, gone)
      const sessions = sessionFolders(found)
      info.annotations.push({ type: 'inainte', description: JSON.stringify({ fisiere: found.map(f => path.relative(app.profileRoot, f)), sesiuni: sessions.map(f => path.relative(app.profileRoot, f)) }) })
      expect(found.length, 'proba vede markerul înainte de ștergere').toBeGreaterThan(0)
      expect(sessions, 'sesiunea Claude locală a chatului e pe disc înainte de ștergere').toContain(planted.doomed)
      expect(sessionFolders(holders(roots, kept)).some(folder => sessions.includes(folder)), 'chatul care rămâne are altă sesiune').toBe(false)
      return sessions
    })
    await pas(info, app, 'Ștergi chatul cu Delete chat', 'Chatul dispare', async () => {
      // Aceeași cerere pe care o trimite meniul Delete chat din aplicație.
      const answer = await api(app, `${setup.wroute}/conversations/${encodeURIComponent(setup.doomed.conversationId)}`, 'DELETE')
      expect(answer.ok).not.toBe(false)
    })
    await pas(info, app, 'Imediat după ștergere cauți ciorna și sesiunea Claude a chatului', 'Ciorna nu mai e în starea proiectului, iar folderul sesiunii a dispărut', async () => {
      let drafts: string[] = [], left: string[] = []
      await expect.poll(() => {
        drafts = holders(roots, draft)
        left = sessions.filter(folder => existsSync(folder))
        return drafts.length + left.length
      }, { timeout: 20_000, intervals: [500, 1000, 2000] }).toBe(0).catch(() => undefined)
      info.annotations.push({ type: 'ciorna-dupa-stergere', description: JSON.stringify({ ciorna: drafts.map(f => path.relative(app.profileRoot, f)), sesiuniRamase: left.map(f => path.relative(app.profileRoot, f)) }) })
      expect(drafts, 'ciorna netrimisă a chatului șters nu mai apare nicăieri').toEqual([])
      expect(left, 'folderul de sesiune Claude al chatului șters a dispărut').toEqual([])
      expect(bystanders(), 'sesiunile altor chaturi și ale altui proiect rămân întregi').toEqual({ chatulCareRamane: true, acelasiChatAltProiect: true })
    })
    await pas(info, app, `Aștepți ${Math.round(WAIT_AFTER_DELETE_MS / 1000)} s și cauți markerul în tot profilul și în proiect`, 'Nu se găsește nicăieri', async () => {
      await app.page.waitForTimeout(WAIT_AFTER_DELETE_MS)
      const found = holders(roots, gone)
      info.annotations.push({ type: 'dupa-stergere', description: JSON.stringify(found.map(f => path.relative(app.profileRoot, f))) })
      expect(found, 'markerul chatului șters nu mai apare').toEqual([])
      // După așteptare: o salvare târzie a căsuței ar fi pus ciorna la loc.
      const drafts = holders(roots, draft)
      info.annotations.push({ type: 'ciorna-dupa-asteptare', description: JSON.stringify(drafts.map(f => path.relative(app.profileRoot, f))) })
      expect(drafts, 'ciorna nu s-a întors după așteptare').toEqual([])
      expect(sessions.filter(folder => existsSync(folder)), 'folderul sesiunii nu s-a întors').toEqual([])
      expect(bystanders(), 'după așteptare, celelalte sesiuni sunt tot întregi').toEqual({ chatulCareRamane: true, acelasiChatAltProiect: true })
    })
    await pas(info, app, 'Închizi și redeschizi aplicația', 'Chatul rămas și istoria lui sunt la loc, markerul șters tot nu apare', async () => {
      await app.restart(); await enterGuest(app)
      await openConversation(app, setup.keeper)
      const rows = await history(app, setup.keeper)
      expect(rows.map(r => r.runId), 'tura chatului rămas e în istorie').toContain(keptRun)
      expect(holders(roots, kept).length, 'markerul chatului rămas e încă salvat').toBeGreaterThan(0)
      await expect(app.page.getByText(kept).first()).toBeVisible({ timeout: 30_000 })
      expect(holders(roots, gone), 'nici după repornire').toEqual([])
      expect(holders(roots, draft), 'nici ciorna, după repornire').toEqual([])
      expect(sessions.filter(folder => existsSync(folder)), 'nici folderul sesiunii, după repornire').toEqual([])
      // Curățenia de la pornire (la 60 s) nu are voie să ia sesiunile chaturilor vii.
      await app.page.waitForTimeout(75_000)
      expect(bystanders(), 'după repornire și curățenia de la pornire, celelalte sesiuni sunt tot întregi').toEqual({ chatulCareRamane: true, acelasiChatAltProiect: true })
    })
  } finally { await app.stop() }
})
