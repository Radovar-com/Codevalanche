// Use a real project and WebView, with a person-owned HTML file and no provider session.
import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, openConversation, seedBaseline } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

test('Pagina din Files în candidatul local', async ({}, info) => {
  test.setTimeout(8 * 60_000)
  const app = await StachetaApp.launch(1)
  const name = 'raport-' + randomUUID().slice(0, 8) + '.html'
  const html = await readFile(path.resolve('desktop/src-tauri/src/native_composition/page_design_example.html'), 'utf8')
  try {
    const workspace = await pas(info, app, 'Pregătești raportul în proiectul de probă', 'Fișierul există în proiect, fără autor atribuit', async () => {
      const w = (await seedBaseline(app, false)).projects[0]!
      const endpoint = '/api/codevalanche/workspaces/' + encodeURIComponent(w.id)
      await api(app, endpoint + '/files', 'PUT', { path:name, content:html, expectedPreviousContentSha256:'absent' })
      const list = await api(app, endpoint + '/artifacts?' + new URLSearchParams({ expectedWorkspaceId:w.id, includePages:'1' }))
      expect(list.documents.some((file:{path:string}) => file.path === name)).toBe(false)
      return w
    })
    async function openFile() {
      await openConversation(app, workspace)
      const toggle = app.page.getByTestId('codevalanche-pane-bar-files')
      if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
      const files = app.page.getByTestId('codevalanche-pane-files-body')
      await files.getByTestId('playlist-file-' + name).click()
      await files.getByRole('button', { name:new RegExp('^(File actions for|Acțiuni pentru fișierul) ' + name.replace(/\./gu, '\\.')) }).filter({ visible:true }).last().click()
      await app.page.getByRole('menuitem', { name:/Open as page|Deschide ca pagină/iu }).click()
      const frame = app.page.getByTestId('artifact-html')
      await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
      await expect(frame.contentFrame().getByRole('heading', { name:'First response times' })).toBeVisible()
      return frame.contentFrame()
    }
    const page = await pas(info, app, 'Deschizi HTML-ul din Files', 'Raportul se deschide în panoul din dreapta', openFile)
    await pas(info, app, 'Schimbi săptămâna din grafic', 'Butonul raportului execută scriptul în cadrul izolat', async () => {
      const button = page.getByRole('button', { name:'Last week' })
      await button.click()
      await expect(button).toHaveAttribute('aria-pressed','true')
      const bg = await page.locator('body').evaluate(body => getComputedStyle(body).getPropertyValue('--page-bg').trim())
      expect(bg).not.toBe('')
    })
    await pas(info, app, 'Redeschizi raportul după repornire', 'Fișierul păstrează conținutul și poate fi deschis din nou', async () => {
      const previous = app.pid
      await app.restart()
      expect(app.pid).not.toBe(previous)
      await enterGuest(app)
      const frame = await openFile()
      await expect(frame.getByRole('button',{name:'This week'})).toHaveAttribute('aria-pressed','true')
    })
  } finally { await app.stop() }
})
