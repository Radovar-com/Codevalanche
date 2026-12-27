import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { verdictTextStergere } from '../lib/adevar-verdict.ts'
import { holders, scan, scanInchis } from '../lib/urme-pe-disc.ts'
import { api, composerInput, enterGuest, finish, history, ownedPath, openConversation, selectPermission, send, type BaselineProject } from '../lib/user-journeys.ts'
import { patchBlock, writeChange } from '../specs/areas/z-setari.ts'
import { pas } from './pas.ts'

// Drumul 27 (24 nov 2026): „Delete chat” făcut ca omul, din meniul chatului, nu prin rută ca Drumul 25.
// Click-dreapta pe cardul chatului → Delete chat → citești ce scrie în fereastră → confirmi. Fereastra spune adevărul
// (26 dec 2026): nu se poate anula, iar fișierele din proiect rămân; copiile celorlalte aplicații sunt explicate în
// docs/deleting-conversations.md. Nu promite „erased”, „permanently”, „for good” sau „definitiv”. Textul e citit în engleză și în
// română; captura ferestrei în română rămâne pe pagina de rezultate. Apoi aceleași căutări ca în Drumul 25.
// Două minute, ca în proba făcută de Sol cu mâna pe 1.1.75.
const WAIT_AFTER_DELETE_MS = Number(process.env.DRUM27_ASTEPTARE_MS || 120_000)
const DIALOG = 'delete-conversation-confirm-dialog'

test('Ștergi chatul din meniul lui, iar fereastra spune ce se șterge cu adevărat (Claude)', async ({}, info) => {
  test.setTimeout(30 * 60_000)
  const app = await StachetaApp.launch()
  const stamp = Date.now().toString(36)
  const gone = `MENIUQUARTZ${stamp.toUpperCase()}`
  const kept = `MENIUPASTRAT${stamp.toUpperCase()}`
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    const setup = await pas(info, app, 'Deschizi un proiect cu două chaturi', 'Ambele chaturi există', async () => {
      const rootDir = path.join(path.resolve(app.profileRoot, 'live/projects'), `stergere-meniu-${stamp}`)
      mkdirSync(rootDir, { recursive: true })
      writeFileSync(path.join(rootDir, 'README.md'), '# Proba stergere din meniu\n')
      for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Proba', '-c', 'user.email=proba@local', 'commit', '-q', '-m', 'start']]) execFileSync('git', args, { cwd: rootDir })
      await ownedPath(app, rootDir)
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: `Proba stergere meniu ${stamp}`, rootDir, startRequestId: `csr_drum27_${stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      const wroute = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
      const make = async (title: string) => (await api(app, wroute + '/conversations', 'POST', { title })).conversation.id as string
      const doomed = { id: workspace.id as string, name: workspace.name, rootDir, conversationId: await make(`De sters din meniu ${stamp}`), key: 'stergere-meniu' } as unknown as BaselineProject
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
    const card = () => app.page.getByTestId('sidebar-conversation-card')
      .and(app.page.locator(`[data-codevalanche-sidebar-row=${JSON.stringify(setup.doomed.conversationId)}]`)).filter({ visible: true }).first()
    const dialog = () => app.page.getByTestId(DIALOG)
    const openDialog = async (label: RegExp) => {
      await card().click({ button: 'right' })
      await app.page.getByRole('menuitem', { name: label }).click()
      await expect(dialog()).toBeVisible({ timeout: 15_000 })
      return (await dialog().innerText()).replace(/\s+/gu, ' ').trim()
    }
    await pas(info, app, 'Click-dreapta pe chat → Delete chat, în engleză', 'Fereastra numește Claude Code și Codex și nu promite mai mult decât face', async () => {
      expect(holders(roots, gone).length, 'markerul e salvat înainte de ștergere').toBeGreaterThan(0)
      const text = await openDialog(/^Delete chat$/u)
      const v = verdictTextStergere(text)
      info.annotations.push({ type: 'text-stergere', description: JSON.stringify({ limba: 'en', text, ...v }) })
      if (!v.ok) throw Error(`${v.fel}: ${text}`)
      await app.page.keyboard.press('Escape')
      await expect(dialog()).toHaveCount(0)
      expect((await api(app, setup.wroute + '/conversations?archived=include')).conversations.map((row: { id: string }) => row.id), 'Escape nu șterge nimic').toContain(setup.doomed.conversationId)
    })
    await pas(info, app, 'Treci aplicația pe română și deschizi din nou Delete chat', 'Fereastra spune același lucru în română, fără „definitiv”', async () => {
      await writeChange(app, patchBlock('localization', { uiLocale: 'ro' }))
      await openConversation(app, setup.doomed)
      const text = await openDialog(/^Șterge conversația$/u)
      const v = verdictTextStergere(text)
      // Captura ferestrei, pentru pagina de rezultate: Maintainer nu a văzut încă noul text pe ecran.
      const shot = path.join(process.env.STACHETA_REZULTATE ?? info.outputDir, 'capturi', 'fereastra-delete-chat-ro.png')
      mkdirSync(path.dirname(shot), { recursive: true })
      await dialog().screenshot({ path: shot })
      info.annotations.push({ type: 'text-stergere', description: JSON.stringify({ limba: 'ro', text, captura: path.basename(shot), ...v }) })
      if (!v.ok) throw Error(`${v.fel}: ${text}`)
    })
    await pas(info, app, 'Confirmi cu „Șterge”', 'Fereastra se închide și chatul dispare din listă', async () => {
      await app.page.getByTestId(`${DIALOG}-confirm`).click()
      await expect(dialog()).toHaveCount(0, { timeout: 60_000 })
      await expect.poll(async () => (await api(app, setup.wroute + '/conversations?archived=include')).conversations.map((row: { id: string }) => row.id), { timeout: 30_000 }).not.toContain(setup.doomed.conversationId)
      await expect(card()).toHaveCount(0, { timeout: 30_000 })
    })
    await pas(info, app, `Aștepți ${Math.round(WAIT_AFTER_DELETE_MS / 1000)} s și cauți markerul în tot profilul și în proiect`, 'Nu se găsește nicăieri', async () => {
      await app.page.waitForTimeout(WAIT_AFTER_DELETE_MS)
      const found = holders(roots, gone)
      info.annotations.push({ type: 'dupa-stergere', description: JSON.stringify(found.map(f => path.relative(app.profileRoot, f))) })
      expect(found, 'markerul chatului șters nu mai apare').toEqual([])
    })
    await pas(info, app, 'Închizi și redeschizi aplicația', 'Chatul rămas și istoria lui sunt la loc, markerul șters tot nu apare', async () => {
      await app.restart(); await enterGuest(app)
      await openConversation(app, setup.keeper)
      expect((await history(app, setup.keeper)).map(r => r.runId), 'tura chatului rămas e în istorie').toContain(keptRun)
      expect(holders(roots, kept).length, 'markerul chatului rămas e încă salvat').toBeGreaterThan(0)
      await expect(app.page.getByText(kept).first()).toBeVisible({ timeout: 30_000 })
      expect(holders(roots, gone), 'nici după repornire').toEqual([])
      await expect(composerInput(app)).toBeVisible()
    })
    await pas(info, app, 'Închizi aplicația și cauți în tot profilul închis', 'Toate fișierele se pot citi și cuvântul chatului șters nu e în niciunul; al chatului rămas e încă salvat', async () => {
      // Cât rulează, aplicația ține unele fișiere doar pentru ea (bazele WebView2), iar un fișier necitit nu
      // dovedește nimic. Proba hotărâtoare se face pe profilul închis: pe 1.1.75 cuvântul rămânea în jurnalul
      // agentului și în datele de completare automată ale WebView2 („Web Data”).
      await app.stop()
      const sters = await scanInchis(roots, gone)
      const ramas = await scanInchis(roots, kept)
      info.annotations.push({ type: 'scanare-profil-inchis', description: JSON.stringify({
        fisiereCitite: sters.citite, necitite: sters.necitite.map(f => path.relative(app.profileRoot, f)),
        cuvantSters: sters.gasit.map(f => path.relative(app.profileRoot, f)), cuvantPastratIn: ramas.gasit.length,
      }) })
      expect(sters.necitite, 'pe profilul închis se citește tot').toEqual([])
      expect(sters.gasit, 'cuvântul chatului șters nu mai e nicăieri în profil și în proiect').toEqual([])
      expect(ramas.gasit.length, 'cuvântul chatului rămas e încă salvat').toBeGreaterThan(0)
    })
  } finally { await app.stop().catch(() => undefined) }
})
