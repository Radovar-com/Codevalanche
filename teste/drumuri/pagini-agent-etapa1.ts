// Stage-one evidence comes from the running candidate, its saved version and an independent browser.
import { chromium, expect, type TestInfo } from '@playwright/test'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, finish, freshConversation, ids, openConversation, send, type BaselineProject, type Harness } from '../lib/user-journeys.ts'
import { getEnvironment } from '../../lib/config/environment.ts'
import { pas } from './pas.ts'

export async function chooseSystemTheme(app: StachetaApp) {
  const p = app.page
  await p.getByTestId(ids.settingsOpen).or(p.getByTestId(ids.sidebar).getByRole('button', { name: /^(Settings|Setări)$/u })).first().click()
  await p.getByTestId(ids.settingsTab('appearance')).or(p.locator('#codevalanche-settings-tab-appearance')).first().click()
  const system = p.getByRole('radio').filter({ has: p.locator('[data-appearance-mode-preview="system"]') })
  await system.click()
  await expect(system).toHaveAttribute('aria-checked', 'true')
  await p.getByTestId(ids.settingsBack).click()
  await expect(composerInput(app)).toBeVisible()
}

export async function inspectPageVersion(app: StachetaApp, workspaceId: string, pageId: string) {
  const params = new URLSearchParams({ expectedWorkspaceId: workspaceId, pageId, version: '1' })
  const read = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}/artifacts?${params}`)
  expect(read.version).toBe(1)
  const checks = read.page.versions.find((v: { version: number }) => v.version === 1)?.checks
  expect(checks, 'Versiunea trebuie să păstreze măsurători de la renderer.').toMatchObject({
    ok: true, usesPageVariables: true, emptyBody: false, scriptErrors: [], blockedRequests: [],
    overflowAt390: { horizontal: false },
  })
  expect(checks.timedOut).not.toBe(true)
  expect(checks.unavailable).not.toBe(true)
  expect(checks.anchors).toBeGreaterThanOrEqual(2)
  expect(checks.bytes).toBe(Buffer.byteLength(read.source, 'utf8'))
  return { inRaport: { versiune: 1, ancore: checks.anchors, octeți: checks.bytes } }
}

export async function checkThemesAndWidth(info: TestInfo, app: StachetaApp, marker: string) {
  const p = app.page
  const frame = p.getByTestId('artifact-html')
  const doc = frame.contentFrame()
  const oldViewport = await p.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  const background = () => doc.locator('body').evaluate(body => getComputedStyle(body).backgroundColor)
  let light = ''
  for (const theme of ['light', 'dark'] as const) {
    await pas(info, app, `Vezi pagina în tema ${theme === 'light' ? 'luminoasă' : 'întunecată'}`, 'Tema reală se aplică în pagină, iar rezultatul butonului rămâne pe ecran', async () => {
      await p.emulateMedia({ colorScheme: theme })
      await expect.poll(() => p.locator('html').evaluate(root => root.classList.contains('dark'))).toBe(theme === 'dark')
      await expect.poll(() => doc.locator('html').evaluate(root => getComputedStyle(root).colorScheme)).toBe(theme)
      if (theme === 'light') light = await background()
      else await expect.poll(background).not.toBe(light)
      await expect(doc.getByText(marker, { exact: true })).toBeVisible()
    })
  }
  // The desktop window never gets narrower than 960 px (STUDIO_MIN_WIDTH in window/mod.rs). Below that the
  // layout turns into the task list, which no user can reach, so the narrow check is the smallest real window
  // with the side panel pulled as narrow as its divider allows. The 390 px phone width is measured by the
  // page checker in Chromium (inspectPageVersion), not here.
  await pas(info, app, 'Îngustezi panoul și verifici pagina', 'Pagina rămâne pe ecran, lizibilă, fără derulare orizontală, în cea mai îngustă fereastră reală', async () => {
    const divider = p.getByTestId('codevalanche-pane-region-divider')
    await p.setViewportSize({ width: 960, height: oldViewport.height })
    const width = () => doc.locator('html').evaluate(() => innerWidth)
    let previous = await width()
    for (let step = 0; step < 24 && await divider.isVisible(); step++) {
      await divider.press('Shift+ArrowRight')
      const now = await width()
      if (now >= previous) break
      previous = now
    }
    await expect(frame).toBeVisible()
    const box = await frame.boundingBox()
    expect(box, 'Cadrul paginii trebuie să aibă un loc pe ecran.').not.toBeNull()
    const onTop = await p.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-testid="artifact-html"]') != null,
      { x: box!.x + box!.width / 2, y: box!.y + Math.min(box!.height / 2, 200) })
    expect(onTop, 'Pagina trebuie să fie deasupra, nu acoperită de lista de sarcini.').toBe(true)
    const sizes = await doc.locator('html').evaluate(root => ({ content: root.scrollWidth, view: root.clientWidth }))
    expect(sizes.view).toBeGreaterThan(0)
    expect(sizes.content).toBeLessThanOrEqual(sizes.view)
    await expect(doc.getByRole('table')).toBeVisible()
    return { inRaport: { fereastră: 960, pagină: sizes.view, conținut: sizes.content } }
  })
  await p.setViewportSize(oldViewport)
}

export function pageMenu(app: StachetaApp) {
  return app.page.getByTestId('published-page-toolbar').getByRole('button', { name: /^(More actions|Mai multe acțiuni)$/iu }).click()
}

export async function checkStandaloneExport(info: TestInfo, app: StachetaApp, title: string, button: string, marker: string) {
  const p = app.page
  const background = () => p.getByTestId('artifact-html').contentFrame().locator('body').evaluate(body => getComputedStyle(body).backgroundColor)
  await pas(info, app, 'Salvezi și redeschizi fișierul de sine stătător', 'Fișierul real păstrează tema și butonul funcționează într-un browser separat', async () => {
    const dir = path.join(getEnvironment().STACHETA_REZULTATE ?? info.outputDir, 'export')
    await mkdir(dir, { recursive: true })
    await pageMenu(app)
    const [download] = await Promise.all([
      p.waitForEvent('download', { timeout: 15_000 }),
      p.getByRole('menuitem', { name: /^(Save as file|Salvează ca fișier)$/iu }).click(),
    ])
    expect(download.suggestedFilename()).toBe(title + '.html')
    const filename = path.join(dir, title + '.html')
    await download.saveAs(filename)
    const html = await readFile(filename, 'utf8')
    expect(html).toContain('prefers-color-scheme')
    const independent = await chromium.launch({ headless: true })
    try {
      const saved = await independent.newPage({ colorScheme: 'dark' })
      await saved.route(/^https?:/u, route => route.abort())
      await saved.goto(pathToFileURL(filename).href)
      await expect(saved.getByRole('heading', { name: title, exact: true })).toBeVisible()
      expect(await saved.locator('body').evaluate(body => getComputedStyle(body).backgroundColor)).toBe(await background())
      await expect(saved.getByText(marker, { exact: true })).toBeHidden()
      await saved.getByRole('button', { name: button, exact: true }).click()
      await expect(saved.getByText(marker, { exact: true })).toBeVisible()
      await saved.screenshot({ path: path.join(dir, 'browser.png') })
    } finally { await independent.close() }
  })
}

export async function copyPageAddress(app: StachetaApp, expected: string) {
  const p = app.page
  await p.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(p.url()).origin })
  await pageMenu(app)
  await p.getByRole('menuitem', { name: /^(Copy link|Copiază linkul)$/iu }).click()
  // Only report a boolean on failure; unrelated system clipboard contents are never logged.
  await expect.poll(() => p.evaluate(async wanted => await navigator.clipboard.readText() === wanted, expected)).toBe(true)
}

export async function stageOnePageProof(info: TestInfo, app: StachetaApp, w: BaselineProject, harness: Harness,
  title: string, pageId: string, marker: string, chooseModel: (app: StachetaApp, harness: Harness) => Promise<void>) {
  const p = app.page
  const frame = p.getByTestId('artifact-html')
  const doc = frame.contentFrame()
  await checkThemesAndWidth(info, app, marker)
  await pas(info, app, 'Citești verificările versiunii', 'Raportul salvat are ancore, temă și măsurători ale paginii publicate', () => inspectPageVersion(app, w.id, pageId))
  await checkStandaloneExport(info, app, title, 'Calculează', marker)
  await pas(info, app, 'Copiezi linkul și îl deschizi din altă conversație', 'Linkul copiat în mesajul persoanei deschide aceeași pagină în proiect', async () => {
    const expected = `codevalanche://page/${pageId}`
    await copyPageAddress(app, expected)
    const other = await freshConversation(app, harness, 'LEGATURA-PAGINA')
    expect(other.id).toBe(w.id)
    expect(other.conversationId).not.toBe(w.conversationId)
    await openConversation(app, other)
    await chooseModel(app, harness)
    const run = await send(app, other, `Pagina de referință este ${expected}. Răspunde doar cu „Primit”.`)
    await finish(app, run, harness)
    const link = p.locator(`a[href="${expected}"]`).first()
    await expect(link).toBeVisible()
    await link.click()
    await expect(frame).toHaveAttribute('title', title)
    await expect(doc.getByRole('heading', { name: title, exact: true })).toBeVisible()
    expect(new URL(p.url()).searchParams.get('conversationId')).toBe(other.conversationId)
  })
}
