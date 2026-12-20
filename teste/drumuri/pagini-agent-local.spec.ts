// Proba Paginilor cu un model local (motorul aplicației), fără conturi: agentul publică o pagină prin codevalanche_page_publish.
// Modelul și llama-server vin prin STACHETA_APP_ENV (magazinul de modele deja descărcat), conexiunea locală se face ca din Setări.
import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, finish, readRun, freshConversation, ids, openConversation, response, seedBaseline, selectPermission, send, type Harness } from '../lib/user-journeys.ts'
import { getEnvironment } from '../../lib/config/environment.ts'
import { pas } from './pas.ts'

const SETARI = '/api/codevalanche-desktop/settings'
const { STACHETA_LOCAL_HARNESS, STACHETA_LOCAL_MODEL, STACHETA_LOCAL_ENGINE_PORT } = getEnvironment()
const harness = (STACHETA_LOCAL_HARNESS ?? 'codex') as Harness
const modelHint = (STACHETA_LOCAL_MODEL ?? 'qwen4').toLowerCase()
const enginePort = Number(STACHETA_LOCAL_ENGINE_PORT ?? '11660')

async function connectLocal(app: StachetaApp) {
  if (getEnvironment().STACHETA_LOCAL_CONNECTED === '1') return { connection: 'deja conectat', localModels: await waitForLocalModels(app) }
  const endpoint = `http://127.0.0.1:${enginePort}`
  const saved = await app.page.evaluate(async ({ route, endpoint }) => {
    const current = await fetch(route, { cache: 'no-store' }).then(r => r.json())
    const providers = [...(current.settings.providers ?? []).filter((row: { providerId: string }) => row.providerId !== 'creator-local'),
      { providerId: 'creator-local', enabled: true, baseUrlOverride: endpoint }]
    const put = await fetch(route, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-codevalanche-settings-revision': current.revision },
      body: JSON.stringify({ ...current.settings, providers }) })
    return { status: put.status, body: await put.text() }
  }, { route: SETARI, endpoint })
  expect(saved.status, saved.body.slice(0, 300)).toBe(200)
  const configured = await response(app, '/api/codevalanche-desktop/connections/configuration', 'POST',
    { action: 'configure_local', slot: 'creator-local', requestId: randomUUID(), label: 'Motor local' })
  expect(configured.status, JSON.stringify(configured.data).slice(0, 300)).toBe(200)
  return { connection: configured.data, localModels: await waitForLocalModels(app) }
}

async function waitForLocalModels(app: StachetaApp) {
  // The engine lists the models it finds in its store; the picker only offers them once /models sees them.
  let seen: string[] = []
  let last = ''
  await expect.poll(async () => {
    const fresh = await response(app, '/api/codevalanche-desktop/models?fresh=1')
    last = JSON.stringify(fresh.data ?? null)
    seen = [...new Set(last.match(/creator-local:[^"]+/gu) ?? [])]
    return seen.some(id => id.toLowerCase().includes(modelHint))
  }, { timeout: 90_000, intervals: [2000, 5000] }).toBe(true).catch(() => {
    writeFileSync(path.join(getEnvironment().STACHETA_REZULTATE ?? '.', 'models-fresh.json'), last)
    throw Error(`Motorul local nu arată „${modelHint}”. Văzute: ${seen.join(', ') || 'niciunul'} || ${last.match(/.{0,200}creator-local.{0,600}/u)?.[0] ?? last.slice(0, 600)}`)
  })
  return seen
}

async function chooseLocalModel(app: StachetaApp) {
  const menu = app.page.getByTestId(ids.modelMenu)
  const tabs = menu.locator('[role="tab"][data-codevalanche-model-picker-family]')
  const offered: string[] = []
  const choice = menu.locator('[data-testid*="' + modelHint + '"]').filter({ visible: true })
  await expect.poll(async () => {
    offered.length = 0
    await app.page.getByTestId(ids.modelTrigger).click()
    await expect(menu).toBeVisible()
    const count = Math.max(1, await tabs.count())
    for (let index = 0; index < count; index++) {
      if (await tabs.count()) {
        const tab = tabs.nth(index)
        await tab.click()
        await expect(tab).toHaveAttribute('aria-selected', 'true')
      }
      if (await choice.count()) return true
      offered.push((await menu.innerText()).replace(/\s+/gu, ' ').trim().slice(0, 200))
    }
    await app.page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    return false
  }, { timeout: 35_000, message: `Modelul local „${modelHint}” trebuie să fie vizibil în selector` }).toBe(true).catch(async cause => {
    const models = await response(app, '/api/codevalanche-desktop/models?view=connections')
    const local = JSON.stringify(models.data).match(/.{0,300}creator-local.{0,500}/u)?.[0] ?? 'fără creator-local'
    throw Error(`Selectorul nu oferă modelul local „${modelHint}”: ${offered.join(' | ')} || inventar: ${local}`, { cause })
  })
  await choice.first().click()
  await expect(menu).toBeHidden()
}

test(`Pagină din agent cu model local (${harness})`, async ({}, info) => {
  test.setTimeout(45 * 60_000)
  const app = await StachetaApp.launch(1)
  const title = `Raport local ${randomUUID().slice(0, 8)}`
  const marker = 'Total confirmat 42'
  try {
    await pas(info, app, 'Deschizi candidatul și conectezi motorul local', 'Conexiunea locală e creată fără niciun cont', async () => {
      await enterGuest(app)
      return { inRaport: await connectLocal(app) }
    })
    const w = await pas(info, app, 'Deschizi un proiect de probă și alegi modelul local', 'Conversația nouă are modelul local selectat', async () => {
      await seedBaseline(app, false)
      const w = await freshConversation(app, harness, 'PAGLOC')
      await openConversation(app, w)
      await chooseLocalModel(app)
      await selectPermission(app, harness, 'full')
      return w
    })
    const agent = await pas(info, app, 'Ceri raportul și publicarea lui', 'Modelul local termină tura', async () => {
      const prompt = `Create the file raport.html in the project folder: a standalone HTML page with an h1 that is exactly "${title}", a table with two rows, and a button labelled exactly "Calculează". When the button is clicked, a script shows the text "${marker}" (hidden at first). Use only made-up local data and inline JavaScript. Then call the tool codevalanche_page_publish exactly once with path raport.html and title "${title}". Stop after it confirms.`
      const runId = await send(app, w, prompt)
      let run: Awaited<ReturnType<typeof finish>> | undefined
      for (let round = 0; round < 16 && !run; round++) {
        try { run = await finish(app, runId, harness) } catch (error) {
          if (/JourneyOutcomeFailure|eșuată/u.test(String(error))) {
            const state = (await readRun(app, runId)).state
            const detail = JSON.stringify({ status: state?.status, error: (state as Record<string, unknown> | undefined)?.error, engine: state?.engine }).slice(0, 1500)
            const messages = (await app.page.locator('main').first().innerText().catch(() => '')).slice(-1200)
            throw Error(`Tura a eșuat: ${detail} || ecran: ${messages}`)
          }
          if (!/timeout|Timed out|expect\.poll/iu.test(String(error)) || round === 15) throw error
        }
      }
      const choice = run!.state?.engine?.modelChoice
      info.annotations.push({ type: 'tură', description: JSON.stringify({ runId, choice }) })
      if (choice?.driverId !== 'creator-local') throw Error(`Tura nu a rulat pe motorul local: ${JSON.stringify(choice)}`)
      return choice.modelId ?? choice.connectionId
    })
    await pas(info, app, 'Deschizi pagina publicată din Artifacts', 'Pagina are titlul, tabelul și butonul cerute', async () => {
      const route = `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/artifacts`
      const list = await api(app, route + '?' + new URLSearchParams({ expectedWorkspaceId: w.id, includePages: '1', conversationId: w.conversationId }))
      const rows = list.pages.filter((row: { title: string }) => row.title === title)
      expect(rows, JSON.stringify(list.pages).slice(0, 400)).toHaveLength(1)
      expect(rows[0].createdBy.conversationId).toBe(w.conversationId)
      const toggle = app.page.getByTestId('codevalanche-pane-bar-artifacts')
      if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
      const back = app.page.getByTestId('artifacts-breadcrumb').getByRole('button').first()
      if (await back.isVisible()) await back.click()
      await app.page.getByTestId('artifacts-all').getByRole('button', { name: title, exact: true }).click()
      const frame = app.page.getByTestId('artifact-html')
      await expect(frame).toHaveAttribute('title', title)
      await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
      const doc = frame.contentFrame()
      await expect(doc.getByRole('heading', { name: title, exact: true })).toBeVisible()
      await expect(doc.getByRole('table')).toBeVisible()
      return { inRaport: { agent, pageId: rows[0].pageId, createdBy: rows[0].createdBy } }
    })
    await pas(info, app, 'Apeși butonul din pagină', 'Pagina arată rezultatul calculului', async () => {
      const doc = app.page.getByTestId('artifact-html').contentFrame()
      await doc.getByRole('button', { name: 'Calculează', exact: true }).click()
      await expect(doc.getByText(marker, { exact: true })).toBeVisible()
    })
  } finally { await app.stop() }
})
