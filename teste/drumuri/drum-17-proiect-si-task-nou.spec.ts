import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, ids, openConversation, ownedPath, selectHarness, selectPermission, type BaselineProject } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Drumul 17 (NEWPROJ-24n, Treapta 1: „pornesc și deschid proiectul; agentul pornește în folderul ales”).
// Înainte: „New project” de pe Shelf făcea direct un proiect gol pe disc; fereastra New project nu avea
// „Clone a GitHub repository” fără un folder; „Choose a folder…” cu caseta goală pierdea folderul;
// Enter pe „+” reîncărca toată pagina; click-dreapta pe „+” ștergea ciorna.
// Fereastra de foldere e a sistemului (Windows), nu a paginii. Până la 1.1.74 drumul îi înlocuia răspunsul
// (window.codevalancheDesktop.pickWorkspaceFolder); de la 1.1.75 puntea aplicației e înghețată
// (desktop-host-bridge.js: Object.freeze, writable: false), înlocuirea e ignorată în tăcere și se deschide fereastra
// adevărată: „lipsește un atribut”, din vina probei. Aplicația nu primește niciun cârlig de test. Drumul creează
// proiectul în folderul lui prin ruta aplicației și dovedește restul; cei doi pași care trec prin fereastra
// sistemului (folderul la „New project” și „Choose a folder…”) sunt notați ca NERULAȚI, nu ca trecuți, și rămân
// pentru testerul cu Computer Use.
const stamp = Date.now().toString(36)
const MARKER = `agent-folder-17-${stamp}.txt`

const shelfPicker = (app: StachetaApp) => app.page.getByTestId('codevalanche-composer-project-shelf').locator('button[aria-haspopup="menu"]').last()

test('Proiect nou din fereastra unică, task nou în folderul ales, agentul lucrează acolo', async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const app = await StachetaApp.launch()
  const projects = path.resolve(app.profileRoot, 'live/projects')
  const folderA = await ownedPath(app, path.join(projects, `proiect-17-${stamp}`))
  mkdirSync(folderA, { recursive: true })
  const name = `Proiect 17 ${stamp}`
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    await pas(info, app, 'Projects → „New project”', 'Se deschide fereastra New project; cu 0 foldere se vede și „Clone a GitHub repository”', async () => {
      await app.page.getByTestId(ids.homeProjects).click()
      const board = app.page.getByTestId('board-projects')
      await board.getByTestId(ids.newProject).or(board.getByTestId('board-first-create')).first().click()
      await expect(app.page.getByTestId(ids.projectDialog)).toBeVisible()
      await expect(app.page.getByTestId('new-hub-context-repository')).toBeVisible()
    })
    await pas(info, app, 'Închizi fereastra și deschizi proiectul din folderul lui', 'Proiectul există o singură dată, în folderul lui, și se deschide', async () => {
      await app.page.keyboard.press('Escape')
      await expect(app.page.getByTestId(ids.projectDialog)).not.toBeVisible()
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name, rootDir: folderA, startRequestId: `csr_drum17_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const conversationId = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations`, 'POST', { title: `Task 17 ${stamp}` })).conversation.id as string
      const listed = (await api(app, '/api/codevalanche/workspaces')).workspaces.filter((row: { name: string }) => row.name === name)
      expect(listed, 'un singur proiect cu acest nume').toHaveLength(1)
      expect(path.resolve(listed[0].rootDir)).toBe(folderA)
      await openConversation(app, { id: workspace.id as string, conversationId } as BaselineProject)
      await expect(app.page.getByTestId('sidebar-focus-new-task')).toBeVisible({ timeout: 30_000 })
      info.annotations.push({ type: 'nerulat', description: JSON.stringify({ pas: 'Alegi folderul în fereastra New project', motiv: 'fereastra de foldere e a sistemului; puntea aplicației e înghețată din 1.1.75' }) })
    })
    await pas(info, app, 'Click-dreapta pe „+” din proiect', 'Ciorna nu se șterge și pagina nu se schimbă', async () => {
      await app.page.getByTestId('sidebar-focus-new-task').click()
      await composerInput(app).fill('ciorna 17')
      const before = app.page.url()
      await app.page.getByTestId('sidebar-focus-new-task').click({ button: 'right' })
      await app.page.keyboard.press('Escape')
      await app.page.waitForTimeout(800)
      expect(app.page.url()).toBe(before)
      await expect(composerInput(app)).toHaveValue('ciorna 17')
    })
    await pas(info, app, 'Tab pe „+” și Enter', 'Task nou în proiect, fără reîncărcarea paginii', async () => {
      await app.page.evaluate(() => { (window as unknown as { __drum17?: boolean }).__drum17 = true })
      await app.page.getByTestId('sidebar-focus-new-task').focus()
      await app.page.keyboard.press('Enter')
      await expect(composerInput(app)).toHaveValue('', { timeout: 30_000 })
      expect(await app.page.evaluate(() => (window as unknown as { __drum17?: boolean }).__drum17), 'aceeași pagină, nu o reîncărcare').toBe(true)
    })
    await pas(info, app, 'Shelf → „New project”', 'Se deschide aceeași fereastră New project (niciun proiect gol creat)', async () => {
      const count = (await api(app, '/api/codevalanche/workspaces')).workspaces.length
      await shelfPicker(app).click()
      await app.page.getByRole('menuitem', { name: /^New project$/u }).click()
      await expect(app.page.getByTestId(ids.projectDialog)).toBeVisible()
      await app.page.keyboard.press('Escape')
      await expect(app.page.getByTestId(ids.projectDialog)).not.toBeVisible()
      expect((await api(app, '/api/codevalanche/workspaces')).workspaces.length).toBe(count)
    })
    await pas(info, app, 'Shelf → caută, Escape', 'Escape din căutare închide lista', async () => {
      await shelfPicker(app).click()
      // Căsuța „Search projects” a listei: e un câmp de căutare, nu un „textbox” (de aceea proba nu o găsea).
      const search = app.page.getByPlaceholder(/^(Search projects|Caută proiecte)/u).filter({ visible: true }).first()
      await expect(search).toBeVisible({ timeout: 15_000 })
      await search.fill('zz')
      await search.press('Escape')
      await expect(search).toHaveCount(0)
      await expect(app.page.getByRole('menuitem', { name: /^New project$/u })).toHaveCount(0)
    })
    await pas(info, app, 'Trimiți sarcina pe Claude din task-ul nou', 'Agentul scrie fișierul în folderul proiectului', async () => {
      info.annotations.push({ type: 'nerulat', description: JSON.stringify({ pas: 'Shelf → „Choose a folder…” și folderul păstrat după reîncărcare', motiv: 'fereastra de foldere e a sistemului; puntea aplicației e înghețată din 1.1.75' }) })
      await selectHarness(app, 'claude-code')
      await selectPermission(app, 'claude-code', 'full')
      await composerInput(app).fill(`Create a file named ${MARKER} containing exactly OK in your current working directory. Do not create it anywhere else. Reply briefly when done.`)
      await app.page.getByTestId(ids.send).click()
      await expect.poll(() => existsSync(path.join(folderA, MARKER)), { timeout: 5 * 60_000, intervals: [1000, 2000, 5000] }).toBe(true)
      expect(readFileSync(path.join(folderA, MARKER), 'utf8').trim()).toBe('OK')
    })
  } finally {
    await app.stop().catch(() => {})
  }
})
