import { expect, test, type Locator, type Page } from '@playwright/test'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { composerInput, enterGuest } from '../lib/user-journeys.ts'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids'
import { pas } from './pas.ts'

// Ecranele schimbate în 1.1.74.2–1.1.74.3, probate în aplicația instalată, pe un profil GOL
// (STACHETA_APPDATA nou): Adaugă conexiune (Alegi > Conectezi, fără nicio cheie), bara Tasks
// (goală, „Start your first task”, card, grupat/plat) și Setările în 10 meniuri cu filele lor,
// legăturile vechi, căutarea și 800x600. Fiecare ecran e fotografiat în modul luminos și întunecat.

const MENIURI = ['general', 'appearance', 'shortcuts', 'profile', 'providers', 'voice', 'plugins', 'projects', 'archive', 'about'] as const
// Filele pe care fiecare meniu TREBUIE să le aibă (Companion apare doar cu telefonul pornit, deci nu e cerut).
const FILE: Partial<Record<(typeof MENIURI)[number], readonly string[]>> = {
  general: ['settings-subtab-general', 'settings-subtab-system-activity'],
  appearance: ['settings-subtab-appearance'],
  plugins: ['settings-subtab-plugins', 'settings-subtab-browser', 'settings-subtab-computer-use'],
  projects: ['settings-subtab-projects', 'settings-subtab-git', 'settings-subtab-recipes'],
  archive: ['settings-subtab-archive', 'settings-subtab-import'],
  about: ['settings-subtab-about', 'settings-subtab-setup-guide', 'settings-subtab-help'],
}
// Legături vechi (secțiuni de dinainte de comasare) și unde trebuie să aterizeze.
const LEGATURI_VECHI = [
  { section: 'power', meniu: 'general', fila: 'settings-subtab-system-activity' },
  { section: 'import', meniu: 'archive', fila: 'settings-subtab-import' },
  { section: 'browser', meniu: 'plugins', fila: 'settings-subtab-browser' },
  { section: 'recipes', meniu: 'projects', fila: 'settings-subtab-recipes' },
  { section: 'feedback', meniu: 'about', fila: 'settings-subtab-help' },
] as const

const settingsPanel = (page: Page) => page.locator('.codevalanche-desktop-settings-panel')
const menu = (page: Page, id: string) => page.getByTestId(ids.settingsTab(id)).or(page.locator(`#codevalanche-settings-tab-${id}`)).first()
const expectMenuActive = async (page: Page, id: string) => expect(menu(page, id)).toHaveAttribute('aria-current', 'page')
const expectTabActive = async (page: Page, testId: string) => expect(page.getByTestId(testId)).toHaveAttribute('aria-selected', 'true')

async function openSettings(page: Page) {
  if (await settingsPanel(page).isVisible()) return
  await page.getByTestId(ids.settingsOpen).or(page.getByTestId(ids.sidebar).getByRole('button', { name: /^(?:Settings|Setări)$/u, exact: true })).first().click()
  await expect(settingsPanel(page)).toBeVisible()
}
async function closeSettings(page: Page) {
  const back = page.getByTestId(ids.settingsBack)
  if (await back.isVisible()) await back.click()
  await expect(settingsPanel(page)).toBeHidden()
}

test('Ecranele noi: Adaugă conexiune, bara Tasks și Setările în 10 meniuri', async ({}, info) => {
  test.setTimeout(12 * 60_000)
  const app = await StachetaApp.launch()
  const both = async (target: Locator, name: string) => {
    for (const scheme of ['light', 'dark'] as const) {
      await app.page.emulateMedia({ colorScheme: scheme })
      await expect(app.page.locator('html')).toHaveAttribute('data-theme-variant', scheme)
      await target.screenshot({ path: info.outputPath(`${name}-${scheme}.png`) })
    }
    await app.page.emulateMedia({ colorScheme: null })
  }
  try {
    await pas(info, app, 'Pornești aplicația pe un profil nou', 'Ecranul principal se deschide', () => enterGuest(app))

    await pas(info, app, 'Setări → AI → „Adaugă conexiune”', 'Pasul 1 din 3 (Alegi) se vede, fără Ollama', async () => {
      await openSettings(app.page)
      await menu(app.page, 'providers').click()
      await app.page.getByTestId('settings-ai-add').click()
      const wizard = app.page.getByTestId('ai-connection-wizard')
      await expect(wizard).toHaveAttribute('data-step', 'choose')
      await expect(wizard.getByText(/Ollama/u)).toHaveCount(0)
      await both(app.page.locator('body'), 'adauga-conexiune-alegi')
    })
    await pas(info, app, 'Alegi o cheie API (Claude)', 'Pasul 2 din 3 (Conectezi) arată câmpul cheii; nu se scrie nicio cheie', async () => {
      const wizard = app.page.getByTestId('ai-connection-wizard')
      await app.page.getByTestId('ai-connection-offer-group-api_key').getByRole('button', { name: /^Claude \(/u }).click()
      await expect(wizard).toHaveAttribute('data-step', 'connect')
      const another = wizard.getByRole('button', { name: /^(?:Add another account or key|Adaugă alt cont sau altă cheie)$/iu })
      if (await another.isVisible()) await another.click()
      await expect(wizard.locator('input[type="password"]')).toBeVisible()
      await both(app.page.locator('body'), 'adauga-conexiune-conectezi')
    })
    await pas(info, app, 'Apeși Înapoi', 'Revii la pasul 1 (Alegi)', async () => {
      const wizard = app.page.getByTestId('ai-connection-wizard')
      await wizard.getByRole('button', { name: /^(?:Back|Înapoi)$/iu }).first().click()
      await expect(wizard).toHaveAttribute('data-step', 'choose')
    })
    await pas(info, app, 'Apeși Escape', '„Adaugă conexiune” se închide, Setările rămân deschise pe AI', async () => {
      await app.page.keyboard.press('Escape')
      await expect(app.page.getByTestId('ai-connection-wizard')).toHaveCount(0)
      await expect(app.page.getByTestId('settings-ai-add')).toBeFocused()
    })

    await pas(info, app, 'Deschizi fiecare din cele 10 meniuri din Setări', 'Fiecare meniu se deschide, iar fiecare filă a lui se poate alege', async () => {
      for (const id of MENIURI) {
        await menu(app.page, id).click()
        await expectMenuActive(app.page, id)
        for (const fila of FILE[id] ?? []) {
          await app.page.getByTestId(fila).click()
          await expectTabActive(app.page, fila)
          await expectMenuActive(app.page, id)
        }
      }
      // Conexiunile telefonului apar ca al 11-lea meniu doar când telefonul e pornit.
      const telefon = await menu(app.page, 'connections').count()
      await expect(app.page.locator('[id^="codevalanche-settings-tab-"]')).toHaveCount(MENIURI.length + telefon)
      await expect(settingsPanel(app.page).getByText(/Ollama/u)).toHaveCount(0)
      await menu(app.page, 'general').click()
      await both(settingsPanel(app.page), 'setari-general')
      await menu(app.page, 'plugins').click()
      await both(settingsPanel(app.page), 'setari-plugins')
    })
    await pas(info, app, 'Deschizi Setările prin legăturile vechi (power, import, browser, recipes, feedback)', 'Fiecare aterizează în meniul și fila potrivite', async () => {
      for (const legatura of LEGATURI_VECHI) {
        await closeSettings(app.page)
        await app.page.evaluate(section => window.dispatchEvent(new CustomEvent('codevalanche-studio-open-settings', { detail: { section } })), legatura.section)
        await expect(settingsPanel(app.page)).toBeVisible()
        await expectMenuActive(app.page, legatura.meniu)
        await expectTabActive(app.page, legatura.fila)
      }
    })
    await pas(info, app, 'Cauți „Terminal” în Setări', 'Lista are fundal plin și duce la fila Git din Spațiu de lucru', async () => {
      await menu(app.page, 'general').click()
      const search = settingsPanel(app.page).getByRole('searchbox').or(settingsPanel(app.page).locator('nav input')).first()
      await search.fill('Terminal')
      const result = settingsPanel(app.page).locator('nav .cv-menu-surface button').filter({ hasText: /terminal/iu }).first()
      await expect(result).toBeVisible()
      const background = await settingsPanel(app.page).locator('nav .cv-menu-surface').first().evaluate(node => getComputedStyle(node).backgroundColor)
      expect(background, 'fundalul listei de căutare').not.toMatch(/rgba\(.*,\s*0\)|transparent/u)
      await both(app.page.locator('body'), 'setari-cautare')
      await result.click()
      await expectMenuActive(app.page, 'projects')
      await expectTabActive(app.page, 'settings-subtab-git')
    })
    await pas(info, app, 'Micșorezi fereastra la 800x600', 'Toate cele 10 meniuri încap fără derulare și se deschid, iar pagina nu derulează în lateral', async () => {
      await app.page.setViewportSize({ width: 800, height: 600 })
      await expect.poll(() => app.page.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([800, 600])
      const nav = settingsPanel(app.page).locator('nav').first()
      await both(app.page.locator('body'), 'setari-800x600')
      const sub = await nav.locator('[data-testid="settings-navigation-scroll"]').evaluate(node => node.scrollHeight - node.clientHeight)
      expect(sub, 'meniul Setări stă sub margine la 800x600 (px)').toBeLessThanOrEqual(1)
      for (const id of MENIURI) {
        await expect(menu(app.page, id)).toBeInViewport()
        await menu(app.page, id).click()
        await expectMenuActive(app.page, id)
      }
      const sideways = await app.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      expect(sideways, 'pagina derulează în lateral la 800x600').toBeLessThanOrEqual(0)
      await app.page.setViewportSize({ width: 1280, height: 800 })
    })

    await pas(info, app, 'Deschizi Tasks pe profilul nou', 'Bara Tasks spune că nu ai sarcini și are un singur buton de început', async () => {
      await closeSettings(app.page)
      const projects = app.page.getByTestId(ids.homeProjects)
      if (!await projects.isVisible()) await app.page.getByTestId('project-tab-home').click()
      await app.page.getByTestId('sidebar-board-conversations').click()
      await expect(app.page.getByTestId('board-conversations')).toBeVisible()
      await both(app.page.locator('body'), 'tasks-panou-gol')
    })
    await pas(info, app, 'Apeși „Start your first task”', 'Panoul se închide și apare locul de scris, cu bara Tasks goală', async () => {
      await app.page.getByTestId('board-conversations').getByTestId('board-new').or(app.page.getByTestId('board-first-create')).first().click()
      await expect(app.page.getByTestId('board-conversations')).toBeHidden({ timeout: 15_000 })
      await expect(composerInput(app)).toBeVisible()
      const tasks = app.page.getByTestId('sidebar-individual-tasks')
      await expect(tasks.getByTestId('sidebar-individual-tasks-empty')).toBeVisible()
      await both(tasks, 'bara-tasks-goala')
    })
    await pas(info, app, 'Trimiți o sarcină scurtă fără proiect', 'Sarcina apare în Tasks ca un card, ca la Proiecte', async () => {
      await composerInput(app).fill('Reply exactly OK. Do not use tools.')
      await app.page.getByTestId(ids.send).click()
      const tasks = app.page.getByTestId('sidebar-individual-tasks')
      await expect(tasks.getByTestId('sidebar-individual-task-bar')).toBeVisible({ timeout: 60_000 })
      await expect(app.page.getByTestId(ids.assistantMessage).last()).toBeVisible({ timeout: 120_000 })
      await expect(tasks.getByTestId('sidebar-project-list')).toBeVisible()
      await both(app.page.locator('body'), 'tasks-cu-sarcina')
    })
    await pas(info, app, 'Schimbi bara Tasks între Grupat și Plat', 'Grupat arată grupele de stare, Plat arată lista simplă', async () => {
      const tasks = app.page.getByTestId('sidebar-individual-tasks')
      await tasks.getByTestId('sidebar-focus-sort').click()
      await app.page.getByTestId('sidebar-focus-view-flat').click()
      await app.page.keyboard.press('Escape')
      await expect(tasks.getByTestId('sidebar-project-list')).toHaveAttribute('data-view', 'flat')
      await both(tasks, 'bara-tasks-plat')
      await tasks.getByTestId('sidebar-focus-sort').click()
      await app.page.getByTestId('sidebar-focus-view-grouped').click()
      await app.page.keyboard.press('Escape')
      await expect(tasks.getByTestId('sidebar-project-list')).not.toHaveAttribute('data-view', 'flat')
      await expect(tasks.locator('[data-testid^="sidebar-group-"]').first()).toBeVisible()
      await both(tasks, 'bara-tasks-grupat')
    })
  } finally { await app.stop() }
})
