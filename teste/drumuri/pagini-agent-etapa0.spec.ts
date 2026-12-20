// Proba etapei 0 urmărește o publicare reală în candidatul construit, cu câte un profil CLI izolat.
import { expect, test, type TestInfo } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { CodevalancheNativeSetupResultSchema } from '../../lib/ai/codevalancheNativeSetupContracts.ts'
import { buildCodevalancheLiveVisualFrameResponseHeaders } from '../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts'
import { buildCodevalanchePageFrameShellDocument, CODEVALANCHE_PAGE_FRAME_ROUTE } from '../../lib/desktop/codevalancheDesktopPageFrame.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, enterGuest, finish, freshConversation, ids, openConversation, response, seedBaseline, selectPermission, send,
  type BaselineProject, type Harness } from '../lib/user-journeys.ts'
import { getEnvironment } from '../../lib/config/environment.ts'
import { pas } from './pas.ts'
import { chooseSystemTheme, inspectPageVersion, stageOnePageProof } from './pagini-agent-etapa1.ts'

const etapaUnu = getEnvironment().STACHETA_PAGINI_ETAPA === '1'

async function observeAccount(app: StachetaApp, harness: Harness) {
  const endpoint = '/api/codevalanche-desktop/connections/native-setup'
  const source = harness === 'codex' ? 'codex-primary' : 'claude-primary'
  const started = await response(app, endpoint, 'POST', { action: 'start', requestId: randomUUID(), source, intent: 'observe' })
  const result = CodevalancheNativeSetupResultSchema.safeParse(started.data)
  if (!result.success || !result.data.setup) return { http: started.status, error: result.success ? result.data.error : 'unknown' }
  let state = result.data.setup
  const query = new URLSearchParams({ flowId: state.flowId, configuredConnectionId: state.configuredConnectionId })
  await expect.poll(async () => {
    if (['waiting', 'pending'].includes(state.state)) {
      const answer = CodevalancheNativeSetupResultSchema.parse((await response(app, endpoint + '?' + query)).data)
      if (!answer.setup) throw Error(`Contul QA ${harness}: ${answer.error ?? 'observație absentă'}`)
      state = answer.setup
    }
    return state.state
  }, { timeout: 45_000 }).not.toMatch(/^(waiting|pending)$/u)
  return { state: state.state, observation: state.observation, error: state.error }
}

async function chooseOfferedModel(app: StachetaApp, harness: Harness) {
  const menu = app.page.getByTestId(ids.modelMenu)
  await app.page.getByTestId(ids.modelTrigger).click()
  const familyTabs = menu.locator('[role="tab"][data-codevalanche-model-picker-family]')
  await familyTabs.first().waitFor()
  const families = await familyTabs.evaluateAll(nodes => nodes.map(node => ({
    family: node.getAttribute('data-codevalanche-model-picker-family')!,
    label: node.getAttribute('aria-label') ?? '',
  })))
  const driver = harness === 'codex' ? 'codex' : 'anthropic-cli'
  const choices = menu.locator(`[data-testid^="playlist-model-${harness}--"], [data-testid^="codevalanche-model-picker-option-${driver}-"]`)
    .filter({ visible: true })
  const offered: string[] = []
  for (const [index, family] of families.entries()) {
    await familyTabs.nth(index).click()
    if (await choices.count()) {
      await choices.first().click()
      await expect(menu).toBeHidden()
      return
    }
    const visible = (await menu.innerText()).replace(/\s+/gu, ' ').trim().slice(0, 180)
    offered.push(`${family.label || family.family}: ${visible}`)
  }
  throw Error(`Selectorul de modele nu oferă ${harness}. File verificate: ${offered.join(' | ')}`)
}

async function openPublished(app: StachetaApp, w: BaselineProject, title: string, agent: string, viaCard = false) {
  if (viaCard) {
    const cards = app.page.getByTestId('published-page-card').filter({ hasText: title })
    await expect(cards).toHaveCount(1)
    await cards.getByRole('button').click()
  } else {
  const toggle = app.page.getByTestId('codevalanche-pane-bar-artifacts')
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
  const breadcrumb = app.page.getByTestId('artifacts-breadcrumb')
  await expect(breadcrumb).toBeVisible()
  const back = breadcrumb.getByRole('button').first()
  if (await back.isVisible()) await back.click()
  await app.page.getByTestId('artifacts-all').getByRole('button', { name: title, exact: true }).click()
  }
  const frame = app.page.getByTestId('artifact-html')
  await expect(frame).toHaveAttribute('title', title)
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
  const doc = frame.contentFrame()
  await expect(doc.getByRole('heading', { name: title, exact: true })).toBeVisible()
  await expect(doc.getByRole('table')).toBeVisible()
  const route = `/api/codevalanche/workspaces/${encodeURIComponent(w.id)}/artifacts`
  const query = new URLSearchParams({ expectedWorkspaceId: w.id, includePages: '1', conversationId: w.conversationId })
  const list = await api(app, route + '?' + query)
  const rows = list.pages.filter((row: { title: string }) => row.title === title)
  expect(rows).toHaveLength(1)
  expect(rows[0].createdBy.conversationId).toBe(w.conversationId)
  expect(rows[0].createdBy.agent).toBe(agent)
  expect(rows[0].latestVersion).toBe(1)
  const read = await api(app, route + '?' + new URLSearchParams({ expectedWorkspaceId: w.id, pageId: rows[0].pageId }))
  return { pageId: read.pageId, sha256: createHash('sha256').update(read.source).digest('hex') }
}

async function verifyScreenshots(info: TestInfo) {
  const rows = info.annotations.filter(note => note.type === 'pas').map(note => JSON.parse(note.description!))
  for (const row of rows) {
    const png = await readFile(path.join(getEnvironment().STACHETA_REZULTATE ?? info.outputDir, 'capturi', row.captura))
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(png.readUInt32BE(16)).toBeGreaterThan(100)
    expect(png.readUInt32BE(20)).toBeGreaterThan(100)
  }
}

for (const harness of ['codex', 'claude-code'] as const) {
  test(`Pagină din agent în candidat (${harness === 'codex' ? 'Codex' : 'Claude'})`, async ({}, info) => {
    test.setTimeout((etapaUnu ? 12 : 7) * 60_000)
    const app = await StachetaApp.launch(harness === 'codex' ? 1 : 2)
    const title = `Raport QA ${randomUUID().slice(0, 8)}`
    const marker = 'Total confirmat 42'
    try {
      await pas(info, app, 'Deschizi candidatul în profilul separat', 'Ecranul Studio răspunde în profilul de probă', async () => {
        const pulse = await app.pulse()
        expect(pulse.missionCliIdentity).toBeNull()
        expect(pulse.chaosScenario).toBeNull()
        expect(pulse.missionScenario).toBeNull()
        await enterGuest(app)
        const frame = await app.page.evaluate(async url => {
          const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
          return { status: r.status, headers: Object.fromEntries(r.headers), body: await r.text() }
        }, CODEVALANCHE_PAGE_FRAME_ROUTE)
        expect(frame.status).toBe(200)
        expect(frame.body).toBe(buildCodevalanchePageFrameShellDocument())
        const expectedHeaders = buildCodevalancheLiveVisualFrameResponseHeaders()
        for (const [name, value] of Object.entries(expectedHeaders)) expect(frame.headers[name.toLowerCase()]).toBe(value)
        return { inRaport: { frameHTTP: frame.status, frameCSP: frame.headers['content-security-policy'] } }
      })
      await pas(info, app, 'Observi starea contului de test', 'Starea disponibilă este consemnată înainte de încercarea din Studio', async () => ({
        inRaport: await observeAccount(app, harness).catch(() => ({ observation: 'necunoscută' })),
      }))
      const w = await pas(info, app, 'Deschizi un proiect de probă și alegi agentul', 'Conversația este nouă, cu modelul oficial selectat', async () => {
        await seedBaseline(app, false)
        const w = await freshConversation(app, harness, 'PAGINA')
        await openConversation(app, w)
        if (etapaUnu) await chooseSystemTheme(app)
        await chooseOfferedModel(app, harness)
        await selectPermission(app, harness, 'full')
        return w
      })
      const agent = await pas(info, app, 'Ceri raportul și publicarea lui', 'Agentul ales termină tura în această conversație', async () => {
        const prompt = `În folderul proiectului de test creează raport.html. Scrie o pagină HTML independentă, în română, cu h1 exact „${title}”, un tabel cu două rânduri și butonul „Calculează”. La apăsare, scriptul afișează exact „${marker}”, ascuns inițial. Folosește numai date inventate locale și JavaScript în pagină. Apelează unealta codevalanche_page_publish o singură dată, cu path raport.html și title „${title}”. Încheie după ce primești confirmarea.`
        const stageOne = `Citește mai întâi ghidul codevalanche_page_guide. Folosește pentru culori și fonturi variabilele --page-*, o cifră principală vizibilă și ancore data-cv-anchor pe tabel și pe cifra principală. Pagina trebuie să încapă la 390px; rulează codevalanche_page_check înainte să publici și repară eventualele probleme. `
        const runId = await send(app, w, (etapaUnu ? stageOne : '') + prompt)
        const run = await finish(app, runId, harness)
        expect(run.state?.workspace?.conversationId).toBe(w.conversationId)
        info.annotations.push({ type: 'tură', description: JSON.stringify({ runId, harness }) })
        const choice = run.state?.engine?.modelChoice
        if (!choice) throw Error('Tura nu identifică agentul care a publicat raportul.')
        return choice.modelId && choice.modelId !== 'codevalanche-harness-default' ? choice.modelId : choice.connectionId
      })
      const before = await pas(info, app, etapaUnu ? 'Deschizi pagina din cardul unic al conversației' : 'Deschizi pagina după titlu din Artifacts', 'Pagina publicată are titlul și tabelul cerute', () => openPublished(app, w, title, agent, etapaUnu))
      await pas(info, app, 'Apeși butonul din pagină', 'Pagina arată rezultatul calculului', async () => {
        const frame = app.page.getByTestId('artifact-html').contentFrame()
        await expect(frame.getByText(marker, { exact: true })).toBeHidden()
        await frame.getByRole('button', { name: 'Calculează', exact: true }).click()
        await expect(frame.getByText(marker, { exact: true })).toBeVisible()
      })
      if (etapaUnu) await stageOnePageProof(info, app, w, harness, title, before.pageId, marker, chooseOfferedModel)
      await pas(info, app, 'Redeschizi aplicația și aceeași pagină', 'Aceeași versiune și aceeași sursă sunt încă în proiect', async () => {
        const previousPid = app.pid
        await app.restart()
        expect(app.pid).not.toBe(previousPid)
        await enterGuest(app)
        await openConversation(app, w)
        expect(await openPublished(app, w, title, agent, etapaUnu)).toEqual(before)
        if (etapaUnu) await inspectPageVersion(app, w.id, before.pageId)
      })
      expect(info.annotations.filter(a => a.type === 'pas')).toHaveLength(etapaUnu ? 13 : 7)
    } finally {
      try { await verifyScreenshots(info) } finally { await app.stop() }
    }
  })
}
