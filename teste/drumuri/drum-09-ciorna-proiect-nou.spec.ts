import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, ownedPath } from '../lib/user-journeys.ts'
import { pas } from './pas.ts'

// Drumul 9 (audit Sol, 23 nov 2026): proiect nou, „+” din lista de sarcini a proiectului, scrii IMEDIAT.
// Înainte: după ~2 s câmpul se golea singur, iar textul se pierdea și după repornire.
// Acum: textul rămâne pe ecran, după reîncărcare și după repornire.
const TEXT = 'ciorna scrisa imediat 0923'

const watchComposer = () => {
  const w = window as unknown as { __ciorna?: Array<[number, string]> }
  if (w.__ciorna) return
  w.__ciorna = []
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!
  Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
    configurable: true,
    get() { return descriptor.get!.call(this) },
    set(next: string) {
      const before = descriptor.get!.call(this) as string
      if (before && !next) w.__ciorna!.push([Math.round(performance.now()), (new Error().stack ?? '').split('\n').slice(1, 30).join(' | ')])
      descriptor.set!.call(this, next)
    },
  })
}

test('Proiect nou: scrii imediat în New task, textul rămâne (și după repornire)', async ({}, info) => {
  test.setTimeout(10 * 60_000)
  const app = await StachetaApp.launch()
  const log: unknown[] = []
  const t0 = Date.now()
  try {
    await pas(info, app, 'Pornești aplicația', 'Ecranul principal se deschide', () => enterGuest(app))
    await pas(info, app, 'Faci un proiect nou', 'Proiectul se deschide', async () => {
      const rootDir = await ownedPath(app, path.resolve(app.profileRoot, 'live/projects', `ciorna-${Date.now().toString(36)}`))
      mkdirSync(rootDir, { recursive: true })
      await ownedPath(app, rootDir)
      const workspace = (await api(app, '/api/codevalanche/workspaces', 'POST', {
        name: 'Proiect ciorna', rootDir, startRequestId: `csr_drum09_${Date.now().toString(36)}`,
        templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
      })).workspace
      // As after "New project": the project opens on its Coordinator.
      const coordinator = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations`, 'POST', { coordinator: true })).conversation
      await app.page.goto(new URL(`/studio?${new URLSearchParams({ workspaceId: workspace.id, conversationId: coordinator.id })}`, app.page.url()).href)
      await expect(composerInput(app)).toBeVisible({ timeout: 30_000 })
      await expect(app.page.getByTestId('sidebar-focus-new-task')).toBeVisible({ timeout: 30_000 })
    })
    await app.page.evaluate(watchComposer)
    app.page.on('request', request => { if (/composer-draft|studio-ui-state|workspaces|settings/u.test(request.url())) log.push([Date.now() - t0, request.method(), request.url().replace(/^.*\/api\//u, ''), request.postData()?.slice(0, 200) ?? null]) })
    app.page.on('framenavigated', frame => { if (frame === app.page.mainFrame()) log.push([Date.now() - t0, 'navigated', frame.url()]) })
    await pas(info, app, 'Apeși „+” în lista de sarcini a proiectului și scrii imediat', 'Textul rămâne după 6 s', async () => {
      await app.page.getByTestId('sidebar-focus-new-task').click()
      const input = composerInput(app)
      await expect(input).toBeVisible({ timeout: 30_000 })
      await expect.poll(() => new URL(app.page.url()).searchParams.get('projectScoped')).toBe('1')
      log.push([Date.now() - t0, 'typing', app.page.url()])
      await input.pressSequentially(TEXT, { delay: 5 })
      log.push([Date.now() - t0, 'typed', await input.inputValue()])
      for (let i = 0; i < 30; i += 1) {
        await app.page.waitForTimeout(200)
        log.push([Date.now() - t0, 'value', await input.inputValue().catch(() => '<gone>')])
      }
      log.push(['cleared-by', await app.page.evaluate(() => (window as unknown as { __ciorna?: unknown }).__ciorna ?? null)])
      await expect(input).toHaveValue(TEXT)
    })
    await pas(info, app, 'Reîncarci', 'Textul e tot acolo', async () => {
      await app.page.reload()
      await expect(composerInput(app)).toHaveValue(TEXT, { timeout: 30_000 })
    })
    await pas(info, app, 'Repornești aplicația', 'Textul e tot acolo', async () => {
      const url = app.page.url()
      await app.restart()
      await app.page.goto(new URL(new URL(url).pathname + new URL(url).search, app.page.url()).href)
      await expect(composerInput(app)).toHaveValue(TEXT, { timeout: 30_000 })
    })
  } finally {
    writeFileSync(path.join(process.env.STACHETA_REZULTATE ?? info.outputDir, 'drum-09-jurnal.json'), JSON.stringify(log, null, 1))
    await app.stop().catch(() => {})
  }
})
