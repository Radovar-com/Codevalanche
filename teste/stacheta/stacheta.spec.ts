// Ștacheta de publicare, căile S2–S5, pe EXE-ul real în modul de test, profil izolat nou.
// Nicio probă nu se sare: o precondiție lipsă (date de cont, CLI) este FAIL cu motivul exact.
import { test, expect, type TestInfo } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { StachetaApp, stachetaEnv } from './aplicatie.ts'
import { api, createProjectThroughUI, enterGuest, finish, health, modelsInventory, openConversation, ownedPath, response, send, type BaselineProject } from '../lib/user-journeys.ts'
import { readCoordinatorMissionRows } from '../lib/mission-journey.ts'
import { CodevalancheNativeSetupResultSchema } from '../../lib/ai/codevalancheNativeSetupContracts'
import { classifyCodevalancheModelSelection } from '../../lib/ai/codevalancheProviderContracts.ts'
import { PLAYLIST_TEST_IDS as ids } from '../../components/ui/test-ids'
import { sanitizeCodevalancheModelPickerTestId } from '../../app/studio/_components/codevalancheStudioModelPickerGroups'
import type { ProjectsOverviewView } from '../../lib/projects/codevalancheProjectsView.ts'

test.describe.configure({ mode: 'default' })

let launched: Promise<StachetaApp> | null = null
async function getApp(): Promise<StachetaApp> {
  launched ??= (async () => {
    const app = await StachetaApp.launch()
    const pulse = await app.pulse()
    const expected = stachetaEnv().expectedVersion
    if (expected) expect(pulse.version, 'Versiunea raportată de aplicație trebuie să fie cea a instalatorului.').toBe(expected)
    return app
  })()
  return launched
}
test.afterAll(async () => { if (launched) await (await launched.catch(() => null))?.stop() })

async function evidence(info: TestInfo, app: StachetaApp | null, observed: Record<string, unknown>) {
  const file = info.outputPath('observat.json')
  let pulse: unknown = null
  if (app?.isRunning()) { try { pulse = await app.pulse() } catch { /* aplicația a căzut */ } }
  await fs.writeFile(file, JSON.stringify({ ...observed, pulse: pulse ? { version: (pulse as any).version, loggedIn: (pulse as any).loggedIn, codexFound: (pulse as any).codexFound, claudeFound: (pulse as any).claudeFound, rustActive: (pulse as any).rustActive, nodeRunning: (pulse as any).nodeRunning } : null }, null, 2))
  await info.attach('observat.json', { path: file, contentType: 'application/json' })
  if (app?.isRunning()) {
    try { const shot = info.outputPath('ecran.png'); await app.page.screenshot({ path: shot, timeout: 10_000 }); await info.attach('ecran.png', { path: shot, contentType: 'image/png' }) } catch { /* fără captură */ }
  }
}

// ---------- Codex: conexiune nativă observată + cel mai ieftin model calificat ----------
type CodexConnection = { connectionId: string; modelId: string; choice: boolean; allModels: string[] }
let codexReady: Promise<CodexConnection> | null = null
const CHEAP = /(nano|mini|haiku|flash|lite|small|spark)/iu

async function observeNative(app: StachetaApp, source: string) {
  const started = await api(app, '/api/codevalanche-desktop/connections/native-setup', 'POST', { action: 'start', requestId: randomUUID(), source, intent: 'observe' })
  const parsed = CodevalancheNativeSetupResultSchema.safeParse(started)
  if (!parsed.success || !parsed.data.setup) throw Error(`Configurarea CLI ${source} nu a întors contractul public.`)
  let observation = parsed.data.setup
  const target = observation
  if (['waiting', 'pending'].includes(observation.state)) {
    await expect.poll(async () => {
      const answer = await api(app, `/api/codevalanche-desktop/connections/native-setup?${new URLSearchParams({ flowId: target.flowId, configuredConnectionId: target.configuredConnectionId })}`)
      const current = CodevalancheNativeSetupResultSchema.safeParse(answer)
      if (!current.success || !current.data.setup) throw Error('Observarea CLI nu a fost confirmată.')
      observation = current.data.setup
      return observation.state
    }, { timeout: 60_000, intervals: [250, 500, 1000] }).not.toMatch(/^(waiting|pending)$/u)
  }
  return observation
}

function ensureCodex(app: StachetaApp): Promise<CodexConnection> {
  codexReady ??= (async () => {
    await enterGuest(app)
    const pulse = await health(app)
    expect(pulse.codexFound, 'Codex CLI nu este găsit pe acest PC (aplicația nu îl vede).').toBe(true)
    const observation = await observeNative(app, 'codex-primary')
    expect(observation.state, 'Conexiunea Codex trebuie observată de aplicație.').toBe('observed')
    expect(observation.observation, 'Codex CLI trebuie să fie autentificat (login oficial).').toBe('authenticated')
    const inventory = await modelsInventory(app, 'fresh')
    const rows = inventory!.entries.filter(row => row.harnessId === 'codex' && row.driverId === 'codex' && row.kind === 'native_account' && row.method === 'official_login')
    expect(rows, 'Trebuie să existe exact o conexiune Codex în „AI-urile tale”.').toHaveLength(1)
    const row = rows[0]!
    expect(row.managedConfiguration?.enabledForNewRuns, 'Conexiunea Codex trebuie să fie activă pentru rulări noi.').not.toBe(false)
    const qualified = row.modelReferences.filter(reference => {
      const selected = classifyCodevalancheModelSelection(reference.modelId)
      const exact = reference.choice
      return selected.kind === 'qualified' && selected.driverId === 'codex' && (!exact || exact.connectionId === row.connectionId)
    })
    expect(qualified.length, 'Conexiunea Codex trebuie să ofere cel puțin un model utilizabil.').toBeGreaterThan(0)
    // Modelul de test fixat de owner (8 nov 2026): Luna. STACHETA_MODEL îl poate schimba; „auto” = cel mai ieftin.
    const wanted = (process.env.STACHETA_MODEL ?? 'gpt-6-luna').trim()
    const pick = wanted === 'auto'
      ? qualified.find(reference => CHEAP.test(reference.modelId)) ?? qualified[0]!
      : qualified.find(reference => reference.modelId === wanted || reference.modelId === 'codex:' + wanted)
    if (!pick) throw Error(`Modelul de test ${wanted} nu este oferit de conexiunea Codex (oferite: ${qualified.map(reference => reference.modelId).join(', ')}).`)
    return { connectionId: row.connectionId, modelId: pick.modelId, choice: !!pick.choice, allModels: qualified.map(reference => reference.modelId) }
  })()
  codexReady.catch(() => { codexReady = null })
  return codexReady
}

async function chooseModel(app: StachetaApp, codex: CodexConnection) {
  const trigger = app.page.getByTestId(ids.modelTrigger).filter({ visible: true })
  await expect(trigger, 'Selectorul de model trebuie să fie vizibil.').toHaveCount(1, { timeout: 30_000 })
  await trigger.click()
  const all = app.page.getByTestId(ids.allModels)
  if (await all.isVisible()) await all.click()
  const configured = app.page.getByTestId(ids.configuredModel('codex', codex.connectionId, codex.modelId))
  const explicit = app.page.getByTestId('codevalanche-model-picker-option-' + sanitizeCodevalancheModelPickerTestId(codex.modelId))
  await expect(configured.or(explicit).first(), `Modelul ${codex.modelId} trebuie să apară în selector.`).toBeVisible({ timeout: 30_000 })
  await (await configured.isVisible() ? configured : explicit).click()
  await expect(app.page.getByTestId(ids.modelMenu)).not.toBeVisible()
}

async function newProject(app: StachetaApp, code: string): Promise<BaselineProject> {
  const key = code.toLowerCase() + '-' + randomUUID().slice(0, 6)
  const rootDir = await ownedPath(app, path.resolve(app.profileRoot, 'live/projects', 'stacheta-' + key))
  await fs.mkdir(rootDir, { recursive: true })
  const created = await api(app, '/api/codevalanche/workspaces', 'POST', { name: 'Stacheta ' + key, rootDir, startRequestId: 'csr_stacheta_' + key.replace(/-/gu, '_'),
    templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '' })
  const workspace = created.workspace
  const title = 'Stacheta ' + code
  const conversation = (await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/conversations`, 'POST', { title })).conversation
  expect(typeof conversation?.id).toBe('string')
  return { key, name: 'Stacheta ' + key, id: workspace.id, rootDir, conversationId: conversation.id, conversationTitle: title, markerPath: '' }
}

// ---------------------------------------------------------------------------------------------

test('S2 — Conectare cu contul dedicat testelor', async ({}, info) => {
  test.setTimeout(12 * 60_000)
  const observed: Record<string, unknown> = {}
  let app: StachetaApp | null = null
  try {
    if (!process.env.STACHETA_CONT_BROWSER) throw Error('Lipsește STACHETA_CONT_BROWSER: folderul Chrome dedicat ștachetei (_stacheta\\profil-chrome), în care te-ai conectat o dată cu Google. Vezi README, „Date pentru S2”.')
    app = await getApp()
    expect((await app.pulse()).loggedIn, 'Profilul nou trebuie să înceapă neconectat.').toBe(false)
    await enterGuest(app)
    await app.page.getByTestId('codevalanche-sidebar-account-trigger').or(app.page.getByRole('button', { name: /^(?:Guest|Invitat)$/u })).first().click() // compact rail since 1.1.72.18: no name span; 1.1.72.20 has no trigger id yet
    await app.page.getByRole('menuitem', { name: /^(?:Sign in|Autentifică-te)$/iu }).click()
    const deadline = Date.now() + (process.env.STACHETA_CONT_INTERACTIV === '1' ? 10 * 60_000 : 5 * 60_000)
    let loggedIn = false
    while (Date.now() < deadline && app.isRunning()) {
      const keep = app.page.getByTestId('guest-adoption-keep')
      if (await keep.isVisible().catch(() => false)) { await keep.click(); await keep.waitFor({ state: 'hidden' }) }
      if ((await app.pulse()).loggedIn === true) { loggedIn = true; break }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    try { const auth = JSON.parse(await fs.readFile(path.join(app.profileRoot, 'control/auth-browser-status.json'), 'utf8')); observed.authBrowser = auth.state; observed.authPagina = auth.page ?? null; observed.aprobare = auth.motiv ?? null } catch { observed.authBrowser = 'nepornit' }
    if (observed.authBrowser === 'aprobare_refuzata') throw Error('Aprobarea automată a refuzat: ' + String(observed.aprobare))
    expect(loggedIn, 'Autentificarea trebuie confirmată de aplicație (loggedIn nativ) în timpul permis.').toBe(true)
    await app.restart()
    expect((await app.pulse()).loggedIn, 'Sesiunea trebuie păstrată după redeschidere.').toBe(true)
    observed.result = 'conectat și păstrat după restart'
  } finally { await evidence(info, app, observed) }
})

test('S3 — Adaugă un furnizor AI (Codex CLI) și apare utilizabil', async ({}, info) => {
  test.setTimeout(5 * 60_000)
  const observed: Record<string, unknown> = {}
  let app: StachetaApp | null = null
  try {
    app = await getApp()
    const codex = await ensureCodex(app)
    observed.codex = { model: codex.modelId, modeleCalificate: codex.allModels }
    // Vizibil în UI: modelul conexiunii adăugate apare și se poate alege în selectorul unui task nou.
    const workspace = await newProject(app, 'S03')
    await openConversation(app, workspace)
    await chooseModel(app, codex)
    // Claude Code CLI: informativ (nu blochează S3), ca să știm ce mai e disponibil pe PC.
    const pulse = await app.pulse()
    observed.claudeFound = pulse.claudeFound
    if (pulse.claudeFound) { try { const claude = await observeNative(app, 'claude-primary'); observed.claude = { state: claude.state, observation: (claude as any).observation ?? null } } catch (error) { observed.claude = 'eroare: ' + String((error as Error).message).slice(0, 200) } }
    observed.result = 'Codex conectat, autentificat, model ales în UI'
  } finally { await evidence(info, app, observed) }
})

test('S4 — Task nou: agentul real răspunde', async ({}, info) => {
  test.setTimeout(6 * 60_000)
  const observed: Record<string, unknown> = {}
  let app: StachetaApp | null = null
  try {
    app = await getApp()
    const codex = await ensureCodex(app)
    const workspace = await newProject(app, 'S04')
    await openConversation(app, workspace)
    await chooseModel(app, codex)
    const marker = 'STACHETA_OK_' + randomUUID().slice(0, 6).toUpperCase()
    const runId = await send(app, workspace, `Reply with exactly ${marker} and nothing else. Do not run commands or edit files.`)
    observed.runId = runId
    const result = await finish(app, runId, 'codex')
    observed.status = result.state?.status
    observed.model = result.state?.engine?.modelChoice?.modelId ?? codex.modelId
    const body = (await app.page.getByTestId(ids.assistantMessage).last().getByTestId(ids.assistantBody).allTextContents()).join(' ')
    observed.raspunsContineMarker = body.includes(marker)
    expect(body, 'Răspunsul agentului trebuie să conțină markerul cerut.').toContain(marker)
    observed.result = 'agentul real a răspuns cu markerul'
  } finally { await evidence(info, app, observed) }
})

test('S5 — O misiune scurtă rulează până la capăt', async ({}, info) => {
  test.setTimeout(20 * 60_000)
  const observed: Record<string, unknown> = {}
  let app: StachetaApp | null = null
  try {
    app = await getApp()
    const codex = await ensureCodex(app)
    const name = await createProjectThroughUI(app, 'S05')
    const location = new URL(app.page.url())
    const id = location.searchParams.get('workspaceId') ?? ''
    const conversationId = location.searchParams.get('conversationId') ?? ''
    expect(id, 'Misiunea nouă trebuie să aibă proiect.').not.toBe('')
    expect(conversationId, 'Misiunea nouă trebuie să aibă coordonator.').not.toBe('')
    const listed = (await api(app, '/api/codevalanche/workspaces')).workspaces as { id: string; name: string; rootDir: string }[]
    const workspace = { id, conversationId, rootDir: listed.find(row => row.id === id && row.name === name)!.rootDir }
    await chooseModel(app, codex)
    const marker = 'STACHETA_MISIUNE_' + randomUUID().slice(0, 6).toUpperCase()
    const runId = await send(app, workspace, `Delegate exactly one worker task titled "Stacheta S05". The worker must reply with exactly ${marker} and must not edit files or run commands. When the worker has reported, tell me the mission is done.`)
    observed.coordinatorRun = runId
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(id)}/projects?view=overview`
    const done = new Set(['verified', 'done_not_verified', 'accepted_by_you'])
    let view: ProjectsOverviewView | null = null
    let approvals = 0
    await expect.poll(async () => {
      // Coordonatorul poate cere o singură aprobare de delegare; o acordăm prin cardul real, de cel mult 3 ori.
      const card = app!.page.getByTestId(ids.approvalCard)
      if (approvals < 3 && await card.isVisible().catch(() => false)) { await app!.page.getByTestId(ids.approvalAllow).click().catch(() => {}); approvals++ }
      const reply = await response(app!, route)
      view = reply.ok && reply.data?.ok ? reply.data.view as ProjectsOverviewView : null
      const tasks = view?.tasks ?? []
      const failed = tasks.find(task => task.nativeError || task.state === 'stopped')
      if (failed) throw Error(`Workerul misiunii a eșuat: ${failed.state} ${failed.nativeError?.outcome ?? ''}`)
      return tasks.length > 0 && tasks.every(task => done.has(task.state) && !task.nativeWorking)
    }, { timeout: 15 * 60_000, intervals: [1000, 2000, 5000] }).toBe(true)
    observed.tasks = (view as ProjectsOverviewView | null)?.tasks?.map(task => ({ title: task.title, state: task.state })) ?? []
    observed.approvals = approvals
    await expect.poll(async () => (await readCoordinatorMissionRows(app as any, { id, conversationId })).length,
      { timeout: 5 * 60_000, intervals: [1000, 3000] }).toBeGreaterThan(0)
    const rows = await readCoordinatorMissionRows(app as any, { id, conversationId })
    observed.rezultateLaCoordonator = rows.length
    observed.markerInRezultat = rows.some(row => row.body.includes(marker))
    // Până la capăt: și tura coordonatorului trezită de rezultat se încheie (nicio tură activă rămasă).
    const active = (pulse: Record<string, any>) => Array.isArray(pulse.activeRuns) ? pulse.activeRuns.length : Number(pulse.activeRuns ?? 0)
    await expect.poll(async () => active(await app!.pulse()), { timeout: 5 * 60_000, intervals: [1000, 3000] }).toBe(0)
    observed.result = 'misiunea s-a încheiat: worker terminat, rezultat livrat coordonatorului'
  } finally { await evidence(info, app, observed) }
})
