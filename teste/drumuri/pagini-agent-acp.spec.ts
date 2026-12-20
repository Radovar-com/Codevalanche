// These opt-in journeys observe actual configured QA connections. Antigravity receives only a human-typed turn.
import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { api, enterGuest, finish, history, ids, modelsInventory, openConversation, ownedPath, project, readRun, seedBaseline, send } from '../lib/user-journeys.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { inspectPageVersion } from './pagini-agent-etapa1.ts'
import { getEnvironment } from '../../lib/config/environment.ts'
import { pas } from './pas.ts'

async function selectConnection(app: StachetaApp, antigravity: boolean) {
  const inventory = await modelsInventory(app)
  const requested = getEnvironment().STACHETA_PAGINI_CONEXIUNE
  const offers = inventory.entries.filter(row => row.harnessId === 'acp' && row.driverId === 'acp'
    && row.externalAgent?.protocolVersion === 1 && row.externalAgent.canInitialize
    && (row.externalAgent.agentId === 'dedicated:antigravity') === antigravity
    && (!requested || row.connectionId === requested))
  expect(offers, 'Alege cu -AcpConnectionId o conexiune ACP configurată și inițializată pe această bandă QA.').toHaveLength(1)
  const offer = offers[0]!
  // Compare the connection id as a value. Display names and the branding of the model are not authority.
  const menu = app.page.getByTestId(ids.modelMenu)
  await app.page.getByTestId(ids.modelTrigger).click()
  const tabs = menu.locator('[role="tab"][data-codevalanche-model-picker-family]')
  await tabs.first().waitFor()
  for (const tab of await tabs.all()) {
    await tab.click()
    const options = menu.locator('[role="menuitemradio"][data-configured-connection]').filter({ visible: true })
    for (const option of await options.all()) {
      if (await option.getAttribute('data-configured-connection') !== offer.connectionId) continue
      await option.click()
      await expect(menu).toBeHidden()
      return offer
    }
  }
  throw Error('Conexiunea QA nu are o opțiune selectabilă în selectorul normal de modele.')
}

const { STACHETA_PAGINI_ACP: selection, STACHETA_PAGINI_ETAPA } = getEnvironment()
if (STACHETA_PAGINI_ETAPA === '1' && (selection === 'acp' || selection === 'antigravity')) {
  const manual = selection === 'antigravity'
  test(manual ? 'Fișier dintr-o tură tastată de om (Antigravity)' : 'Publicare prin conexiune configurată (ACP)', async ({}, info) => {
    test.setTimeout((manual ? 18 : 9) * 60_000)
    const app = await StachetaApp.launch(manual ? 4 : 3)
    try {
      const { w, offer } = await pas(info, app, 'Deschizi proiectul și alegi conexiunea de pe banda QA', 'Conexiunea selectată este chiar oferta ACP din inventarul acestei benzi', async () => {
        const pulse = await app.pulse()
        expect(pulse.testMode).toBe(true)
        expect(pulse.chaosScenario).toBeNull()
        expect(pulse.missionScenario).toBeNull()
        await enterGuest(app)
        await seedBaseline(app, false)
        const baseline = await project(app)
        const title = `Pagină QA ${selection} ${randomUUID().slice(0, 8)}`
        const made = await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(baseline.id)}/conversations`, 'POST', { title })
        const w = { ...baseline, conversationId: made.conversation.id as string, conversationTitle: title }
        expect(made.conversation.workspaceId).toBe(baseline.id)
        await openConversation(app, w)
        return { w, offer: await selectConnection(app, manual) }
      })
      const name = `raport-${randomUUID().slice(0, 8)}.html`
      const title = 'Raport de serviciu'
      const filename = await ownedPath(app, path.join(w.rootDir, name))
      await expect(lstat(filename)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await history(app, w)).toHaveLength(0)
      const runId = await pas(info, app, manual ? 'Omul redactează și trimite propria cerere în fereastra vizibilă' : 'Agentul ACP verifică și publică raportul',
        'Tura terminată identifică aceeași conexiune; fișierul există în proiectul de probă', async () => {
          let id: string
          if (manual) {
            console.log(`Observator Antigravity: fereastra QA este deschisă. Scrie și trimite chiar tu o cerere pentru o pagină cu numele de fișier ${name}, un titlu și un tabel. Aștept 12 minute.`)
            await expect.poll(async () => (await history(app, w)).length, { timeout: 12 * 60_000, intervals: [1000, 2000] }).toBe(1)
            id = (await history(app, w))[0]!.runId
            await expect.poll(async () => (await readRun(app, id)).state?.status, { timeout: 180_000 }).toMatch(/^(finished|failed|cancelled|interrupted)$/u)
          } else {
            const prompt = `Citește ghidul de pagini. Creează în ${name} o pagină HTML completă cu titlul și h1 „${title}”, cifră mare, tabel, cel puțin două ancore, culori și font din variabilele gazdei. Rulează codevalanche_page_check, repară problemele și publică exact o dată cu codevalanche_page_publish, titlul „${title}”.`
            id = await send(app, w, prompt)
            await finish(app, id, 'acp')
          }
          const state = (await readRun(app, id)).state
          expect(state?.status).toBe('finished')
          expect(state?.engine?.modelChoice?.connectionId).toBe(offer.connectionId)
          expect(state?.engine?.modelChoice?.harnessId).toBe('acp')
          expect((await lstat(await ownedPath(app, filename))).isFile()).toBe(true)
          info.annotations.push({ type: 'tură', description: JSON.stringify({ runId: id, agent: offer.externalAgent?.agentId }) })
          return id
        })
      const endpoint = `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/artifacts`
      const query = new URLSearchParams({ expectedWorkspaceId: w.id, conversationId: w.conversationId, includePages: '1' })
      if (manual) {
        await pas(info, app, 'Deschizi fișierul din Files', 'HTML-ul apărut în timpul turei umane se deschide în cadrul izolat', async () => {
          const toggle = app.page.getByTestId('codevalanche-pane-bar-files')
          if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
          const files = app.page.getByTestId('codevalanche-pane-files-body')
          await files.getByTestId('playlist-file-' + name).click()
          await files.getByRole('button', { name: new RegExp('^(File actions for|Acțiuni pentru fișierul) ' + name.replace(/\./gu, '\\.')) }).filter({ visible: true }).last().click()
          await app.page.getByRole('menuitem', { name: /Open as page|Deschide ca pagină/iu }).click()
          const frame = app.page.getByTestId('artifact-html')
          await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
          await expect(frame.contentFrame().getByRole('heading').first()).toBeVisible()
          await expect(frame.contentFrame().getByRole('table').first()).toBeVisible()
        })
        await pas(info, app, 'Verifici urma de autor pentru fișier', 'Artifacts leagă fișierul de conversația cu unica tură Antigravity', async () => {
          const listing = await api(app, endpoint + '?' + query)
          expect(listing.pages.filter((row: { createdByRunId?: string }) => row.createdByRunId === runId)).toHaveLength(0)
          const files = listing.documents.filter((file: { path: string; conversationId: string }) => file.path === name && file.conversationId === w.conversationId)
          expect(files, 'Calea prin Files se verifică separat; lipsește dovada de atribuire din Artifacts.').toHaveLength(1)
          return { inRaport: { agent: offer.externalAgent?.agentId, fișier: name, atribuit: true } }
        })
      } else {
        await pas(info, app, 'Deschizi pagina din cardul ACP', 'Cardul și măsurătorile aparțin publicării din tura ACP reală', async () => {
          const card = app.page.getByTestId('published-page-card').filter({ hasText: title })
          await expect(card).toHaveCount(1)
          await card.getByRole('button').click()
          await expect(app.page.getByTestId('artifact-html').contentFrame().getByRole('heading', { name: title })).toBeVisible()
          const listing = await api(app, endpoint + '?' + query)
          const matches = listing.pages.filter((row: { createdByRunId: string }) => row.createdByRunId === runId)
          expect(matches).toHaveLength(1)
          return inspectPageVersion(app, w.id, matches[0].pageId)
        })
      }
    } finally { await app.stop() }
  })
}
