// Offline WebView acceptance. A local fixture publisher and two synthetic messages supply data, never agent proof.
import { expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, freshConversation, openConversation, response, seedBaseline } from '../lib/user-journeys.ts'
import { getEnvironment } from '../../lib/config/environment.ts'
import { pas } from './pas.ts'
import { checkStandaloneExport, checkThemesAndWidth, chooseSystemTheme, copyPageAddress, pageMenu } from './pagini-agent-etapa1.ts'

const exec = promisify(execFile)

test('Pagini în candidat cu date QA pregătite offline', async ({}, info) => {
  test.setTimeout(9 * 60_000)
  const helper = getEnvironment().STACHETA_PAGINI_FIXTURE_EXE
  if (!helper || !path.isAbsolute(helper)) throw Error('Indică executabilul Cargo de fixtură prin STACHETA_PAGINI_FIXTURE_EXE.')
  const app = await StachetaApp.launch(1)
  const fixture = 'qa-pages-' + randomUUID()
  const title = 'Raport QA ' + fixture.slice(-8)
  const frames = app.page.getByTestId('artifact-html')
  const mark = (n: number) => 'Ediția de probă ' + n
  try {
    const { w, other, id } = await pas(info, app, 'Pregătești două versiuni și două conversații de probă', 'Serviciul real salvează datele sintetice în banda QA', async () => {
      await enterGuest(app)
      await seedBaseline(app, false)
      const w = await freshConversation(app, 'codex', 'OFFLINE-PAGINI')
      const other = await freshConversation(app, 'codex', 'OFFLINE-LINK')
      const endpoint = `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}`
      const manifest = (await api(app, endpoint)).workspace
      expect(manifest.id).toBe(w.id)
      const sample = await readFile(path.resolve('desktop/src-tauri/src/native_composition/page_design_example.html'), 'utf8')
      let id = '-'
      for (const version of [1, 2]) {
        const name = `${fixture}-v${version}.html`
        const html = sample.replaceAll('First response times', title).replace('<div class="answer">', `<p data-cv-anchor="edition">${mark(version)}</p><div class="answer">`)
        await api(app, endpoint + '/files', 'PUT', { path: name, content: html, expectedPreviousContentSha256: 'absent' })
        const { stdout } = await exec(helper, [w.id, manifest.tenantId, manifest.ownerId, w.conversationId, fixture, title, String(version), id], { windowsHide: true })
        const receipt = JSON.parse(stdout)
        expect(receipt.version).toBe(version)
        if (version === 2) expect(receipt.page_id).toBe(id)
        id = receipt.page_id
      }
      const address = 'codevalanche://page/' + id
      const messages = (conversation: string, role: 'user' | 'assistant', body: string) => api(app,
        endpoint + '/conversations/' + encodeURIComponent(conversation) + '/messages', 'POST', { messages: [{
          id: 'qa-msg-' + randomUUID(), role, title: 'Fixtură QA offline', body, createdAt: new Date().toISOString(),
          ...(role === 'assistant' ? { runId: fixture } : {}),
        }] })
      await messages(w.conversationId, 'user', 'Mesaj pregătit pentru proba locală de pagini.')
      await messages(w.conversationId, 'assistant', 'Acest raport a fost pregătit prin fixtura QA locală.')
      await messages(other.conversationId, 'user', 'Fixtură de link în altă conversație: ' + address)
      return { w, other, id, inRaport: { proveniență: 'fixtură locală, fără agent și fără măsurători de browser simulate', versiuni: 2 } }
    })
    const card = () => app.page.getByTestId('published-page-card').filter({ hasText: title })
    const toolbar = () => app.page.getByTestId('published-page-toolbar')
    const versionName = (n: number) => new RegExp(`^(Version|Versiunea) ${n}$`, 'iu')
    async function visibleVersion(n: number) {
      const frame = app.page.getByTestId('artifact-html')
      await expect(frame).toHaveAttribute('title', title)
      await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
      await expect(frame.contentFrame().getByText(mark(n), { exact: true })).toBeVisible()
      await expect(toolbar().getByRole('button', { name: versionName(n) })).toBeVisible()
    }
    await pas(info, app, 'Deschizi cardul unic din conversație', 'Cardul fixturii deschide cea mai recentă versiune', async () => {
      await openConversation(app, w)
      await chooseSystemTheme(app)
      await expect(card()).toHaveCount(1)
      await card().getByRole('button').click()
      await visibleVersion(2)
      await frames.contentFrame().getByRole('button', { name: 'Last week' }).click()
      await expect(frames.contentFrame().getByRole('button', { name: 'Last week' })).toHaveAttribute('aria-pressed', 'true')
    })
    const changed = 'Median minutes to first reply last week. Shorter is faster.'
    await checkThemesAndWidth(info, app, changed)
    await checkStandaloneExport(info, app, title, 'Last week', changed)
    await pas(info, app, 'Alegi versiunea veche', 'Sursa versiunii 1 se afișează și este disponibilă revenirea la ultima', async () => {
      await toolbar().getByRole('button', { name: versionName(2) }).click()
      await app.page.getByRole('menuitem', { name: /(Version|Versiunea) 1.*Offline QA fixture/iu }).click()
      await visibleVersion(1)
    })
    await pas(info, app, 'Revii la lista Pagini', 'Fila Pagini conține un singur raport cu acest titlu și îl deschide la versiunea 2', async () => {
      await app.page.getByTestId('artifacts-breadcrumb').getByRole('button').first().click()
      await app.page.getByTestId('artifacts-filter-pages').click()
      const row = app.page.getByTestId('artifacts-all').getByRole('button', { name: title, exact: true })
      await expect(row).toHaveCount(1)
      await row.click()
      await visibleVersion(2)
    })
    await pas(info, app, 'Deschizi linkul din cealaltă conversație', 'Linkul din mesajul pregătit rezolvă aceeași pagină în proiect', async () => {
      await copyPageAddress(app, 'codevalanche://page/' + id)
      await openConversation(app, other)
      const link = app.page.locator(`a[href="codevalanche://page/${id}"]`)
      await expect(link).toHaveCount(1)
      await link.click()
      await visibleVersion(2)
      expect(new URL(app.page.url()).searchParams.get('conversationId')).toBe(other.conversationId)
    })
    await pas(info, app, 'Repornești și deschizi din nou cardul', 'Atât cardul cât și sursa versiunii 2 se păstrează', async () => {
      const before = app.pid
      await app.restart()
      expect(app.pid).not.toBe(before)
      await enterGuest(app)
      await openConversation(app, w)
      await expect(card()).toHaveCount(1)
      await card().getByRole('button').click()
      await visibleVersion(2)
    })
    await pas(info, app, 'Anulezi o ștergere', 'Fixtura și versiunea 2 sunt încă deschise', async () => {
      await pageMenu(app)
      await app.page.getByRole('menuitem', { name: /^(Delete|Șterge)$/iu }).click()
      const dialog = app.page.getByRole('alertdialog').or(app.page.getByRole('dialog')).filter({ hasText: title })
      await expect(dialog).toBeVisible()
      await dialog.getByRole('button', { name: /^(Cancel|Anulează)$/iu }).click()
      await expect(dialog).toBeHidden()
      await visibleVersion(2)
    })
    await pas(info, app, 'Confirmi ștergerea fixturii și încerci linkul', 'Cardul dispare și linkul afișează starea pentru o pagină inexistentă', async () => {
      await pageMenu(app)
      await app.page.getByRole('menuitem', { name: /^(Delete|Șterge)$/iu }).click()
      const dialog = app.page.getByRole('alertdialog').or(app.page.getByRole('dialog')).filter({ hasText: title })
      const artifacts = '/api/codevalanche/workspaces/' + encodeURIComponent(w.id) + '/artifacts'
      const [deletion] = await Promise.all([
        app.page.waitForResponse(reply => new URL(reply.url()).pathname === artifacts
          && reply.request().method() === 'POST' && reply.request().postDataJSON()?.action === 'deletePage'),
        dialog.getByRole('button', { name: /^(Delete|Șterge)$/iu }).click(),
      ])
      const payload = await deletion.text()
      expect(deletion.status(), 'POST deletePage: ' + payload.slice(0, 800)).toBe(200)
      expect(JSON.parse(payload)).toMatchObject({ ok: true })
      await expect(dialog).toBeHidden()
      const query = new URLSearchParams({ expectedWorkspaceId: w.id, pageId: id })
      await expect.poll(async () => (await response(app, artifacts + '?' + query)).status).toBe(404)
      await expect(card()).toHaveCount(0)
      await openConversation(app, other)
      await app.page.locator(`a[href="codevalanche://page/${id}"]`).click()
      await expect(app.page.getByText(/^(This page no longer exists\.|Pagina nu mai există\.)$/iu)).toBeVisible()
      await expect(app.page.getByTestId('artifact-html')).toHaveCount(0)
    })
  } finally { await app.stop() }
})
