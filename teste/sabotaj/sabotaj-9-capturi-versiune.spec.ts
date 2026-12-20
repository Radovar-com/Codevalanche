// Proba 9 (28 nov 2026): capturile reale pe care Maintainer le vede înainte ca schimbările vizibile să rămână, plus două
// gesturi de treapta 1 pe aplicația instalată. Totul pe o copie de test, profil izolat, procese oprite numai după PID.
//   K1 · o rulare care schimbă 5 fișiere: rândurile diferențelor stau închise (pragul e 3)
//   K2 · ecranul Git (Activitate) și Browserul se încarcă normal
//   K3 · o rulare în curs, ciornă în căsuță, Quit → repornire: rularea apare întreruptă, ciorna e la loc
//   K4 · pornire fără rețea: conversațiile se văd
// Cereri reale către agent: K1 una, K3 una; K4 niciuna.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { getEnvironment } from '../../lib/config/environment.ts'
import { installerHashes } from '../../scripts/release/installer-file-identity.mjs'
import { StachetaApp, stachetaEnv } from '../stacheta/aplicatie.ts'
import { composerInput, history, ids, openConversation, readRun, send } from '../lib/user-journeys.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier, scriptTicuri } from '../examen/atelier.ts'
import { Internet } from './unelte.ts'
import {
  captureCheckoutStamp, capturePngReceipt, k1CaptureName, k1Files, k1ResponseId, k1Steps, k1Title,
  k2Branch, k2CaptureNames, k2Title,
} from './installer-capture-witness.ts'
import { k3CaptureName, k3SchedulerTenant, k3Steps, k3Title, postQuitResumeWitness } from './k3-restart-sweeps.ts'
import { k4CaptureName, k4OfflineWitness, k4Title, type K4Selection } from './k4-offline-witness.ts'

const mediu = getEnvironment()
// Capturile merg în folderul de rezultate al testului (capturi-maintainer).
let dirTest = '.'
test.beforeEach(({}, info) => { dirTest = info.outputDir })
const capturi = () => { const dir = path.join(dirTest, "capturi-maintainer"); mkdirSync(dir, { recursive: true }); return dir }
const fa = async (app: StachetaApp, nume: string) => app.page.screenshot({ path: path.join(capturi(), `${nume}.png`) })

test(k1Title, async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const checkoutBefore = captureCheckoutStamp()
  const { exe, results } = stachetaEnv()
  const captureDirectory = path.relative(results, info.outputDir).split(path.sep).join('/')
  const { sha256: exeSha256 } = await installerHashes(exe)
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'codex', 'K1')
  try {
    expect(app.exe).toBe(exe)
    await pas(info, app, k1Steps[0], 'Căsuța e gata de scris', async () => {
      await a.proiect({ 'README.md': '# Proiect de proba\n' })
    })
    await pas(info, app, k1Steps[1], 'Sub răspuns, cinci rânduri de fișiere, închise', async () => {
      const cod = a.cod('CINCI')
      const userMessages = app.page.getByTestId(ids.userMessage)
      await expect(userMessages).toHaveCount(0)
      const historyBefore = (await history(app, a.w)).map(row => row.runId)
      expect(historyBefore).toEqual([])
      const runId = await send(app, a.w,
        `In your current working directory create the files ${k1Files.join(', ')}, each with its own name as its single line. Do not run anything else. When you are done, tell me in one short sentence and include the code ${cod}.`)
      expect(await a.raspuns(cod), 'agentul a răspuns').toContain(cod)
      let state: Awaited<ReturnType<typeof readRun>>['state']
      await expect.poll(async () => {
        state = (await readRun(app, runId)).state
        return state?.status
      }, { timeout: 30_000 }).toBe('finished')
      const harness = state?.engine?.modelChoice?.harnessId
      expect(harness).toBe('codex')
      const responseId = k1ResponseId(runId)
      const answer = app.page.getByTestId(ids.assistantMessage)
        .and(app.page.locator('[data-message-id=' + JSON.stringify(responseId) + ']'))
      await expect(answer).toHaveCount(1)
      await expect(answer).toContainText(cod)
      const files = answer.locator('details[data-changed-file-path]')
      await expect(files).toHaveCount(k1Files.length, { timeout: 30_000 })
      await files.first().scrollIntoViewIfNeeded()
      await expect(files.filter({ visible: true })).toHaveCount(k1Files.length)
      const rows = await files.evaluateAll(elements => elements.map(row => ({
        file: row.getAttribute('data-changed-file-path'),
        open: (row as HTMLDetailsElement).open,
        responseId: row.closest('article[data-chat-speaker="assistant"]')?.getAttribute('data-message-id'),
      })))
      expect(rows.map(row => row.file).sort()).toEqual(k1Files.toSorted())
      expect(rows.every(row => row.open === false && row.responseId === responseId)).toBe(true)
      const capture = await fa(app, k1CaptureName)
      await expect(userMessages).toHaveCount(1)
      await expect(userMessages).toContainText(cod)
      const submissionCount = await userMessages.count()
      const historyAfter = (await history(app, a.w)).map(row => row.runId)
      expect(historyAfter).toEqual([runId])
      const { testMode, pid, runId: launchId, version, homeReadyAtEpochMs } = await app.pulse()
      expect((await installerHashes(app.exe)).sha256).toBe(exeSha256)
      const checkoutAfter = captureCheckoutStamp()
      expect(checkoutAfter.commit).toBe(checkoutBefore.commit)
      info.annotations.push({ type: 'capturi-K1', description: JSON.stringify({
        checkout: { before: checkoutBefore, after: checkoutAfter }, captureDirectory,
        launch: { pid: app.pid, runId: app.runId, startedAt: app.startedAt, exeSha256,
          pulse: { testMode, pid, runId: launchId, version, homeReadyAtEpochMs } },
        turn: { harness, status: state?.status, runId, responseId, historyBefore, historyAfter, submissionCount, rows },
        capture: capturePngReceipt(k1CaptureName, capture),
      }) })
    })
  } finally { await app.stop() }
})

test(k2Title, async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const checkoutBefore = captureCheckoutStamp()
  const { exe, results } = stachetaEnv()
  const captureDirectory = path.relative(results, info.outputDir).split(path.sep).join('/')
  const { sha256: exeSha256 } = await installerHashes(exe)
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'codex', 'K2')
  try {
    expect(app.exe).toBe(exe)
    const visibleAlerts = app.page.locator('[role="alert"]').filter({ visible: true })
    await a.proiect({ 'README.md': '# Proiect de proba\n' }, repo => repo.git('branch', '-m', k2Branch), { selecteazaAgentul: false })
    const git = await pas(info, app, 'Deschizi Activitatea (Git)', 'Ecranul Git se încarcă, fără eroare', async () => {
      const toggle = app.page.locator('[aria-controls="codevalanche-studio-activity-summary"]').filter({ visible: true }).first()
      if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
      const activity = app.page.locator('#codevalanche-studio-activity-summary')
      await expect(activity).toHaveAttribute('aria-hidden', 'false')
      const branchLabel = activity.getByText(k2Branch, { exact: true }).first()
      await expect(branchLabel).toBeVisible({ timeout: 30_000 })
      const branch = (await branchLabel.innerText()).trim()
      expect(branch).toBe(k2Branch)
      const capture = await fa(app, k2CaptureNames.git)
      const alerts = (await visibleAlerts.allInnerTexts()).map(text => text.trim()).filter(Boolean)
      info.annotations.push({ type: 'capturi-K2-git', description: JSON.stringify({ branch, alerte: alerts }) })
      expect(alerts).toEqual([])
      await toggle.click()
      return { branch, alerts, capture }
    })
    await pas(info, app, 'Deschizi Browserul (Ctrl+3)', 'Browserul se deschide, fără eroare', async () => {
      await app.page.keyboard.press('Control+3')
      const toolbar = app.page.getByTestId('codevalanche-browser-toolbar').filter({ visible: true }).first()
      await expect(toolbar).toBeVisible({ timeout: 20_000 })
      const capture = await fa(app, k2CaptureNames.browser)
      const toolbarVisible = await toolbar.isVisible()
      const alerts = (await visibleAlerts.allInnerTexts()).map(text => text.trim()).filter(Boolean)
      expect(toolbarVisible).toBe(true)
      expect(alerts).toEqual([])
      const { testMode, pid, runId, version, homeReadyAtEpochMs } = await app.pulse()
      expect((await installerHashes(app.exe)).sha256).toBe(exeSha256)
      const checkoutAfter = captureCheckoutStamp()
      expect(checkoutAfter.commit).toBe(checkoutBefore.commit)
      info.annotations.push({ type: 'capturi-K2', description: JSON.stringify({
        checkout: { before: checkoutBefore, after: checkoutAfter }, captureDirectory,
        launch: { pid: app.pid, runId: app.runId, startedAt: app.startedAt, exeSha256,
          pulse: { testMode, pid, runId, version, homeReadyAtEpochMs } },
        git: { branch: git.branch, alerts: git.alerts },
        browser: { toolbarVisible, alerts },
        captures: { git: capturePngReceipt(k2CaptureNames.git, git.capture),
          browser: capturePngReceipt(k2CaptureNames.browser, capture) },
      }) })
      await app.page.keyboard.press('Control+3').catch(() => undefined)
    })
  } finally { await app.stop() }
})

test(k3Title, async ({}, info) => {
  test.setTimeout(15 * 60_000)
  const checkoutBefore = captureCheckoutStamp()
  const { exe, results } = stachetaEnv()
  const captureDirectory = path.relative(results, info.outputDir).split(path.sep).join('/')
  const { sha256: beforeSha256 } = await installerHashes(exe)
  const app = await StachetaApp.launch()
  const a = new Atelier(app, 'codex', 'K3')
  const ciorna = `Ciorna de dupa Quit ${Date.now()}`
  const observeLaunch = async (exeSha256: string) => {
    const { testMode, pid, runId, version, homeReadyAtEpochMs } = await app.pulse()
    return { pid: app.pid, runId: app.runId, startedAt: app.startedAt, exeSha256,
      pulse: { testMode, pid, runId, version, homeReadyAtEpochMs } }
  }
  try {
    expect(app.exe).toBe(exe)
    const runId = await pas(info, app, k3Steps[0], 'Agentul lucrează, ciorna e în căsuță', async () => {
      await a.proiect({ 'tic.cjs': scriptTicuri('tic.txt', 120) })
      const runId = await send(app, a.w, 'Run the foreground shell command node tic.cjs and wait for it to end. Then reply DONE.')
      await expect.poll(() => a.stopVizibil(), { timeout: 90_000 }).toBe(true)
      await expect.poll(() => existsSync(path.join(a.dir, 'tic.txt')), { timeout: 90_000 }).toBe(true)
      await composerInput(app).fill(ciorna)
      await expect(composerInput(app)).toHaveValue(ciorna)
      return runId
    })
    await pas(info, app, k3Steps[1], 'Rularea apare întreruptă, nu „în lucru”; ciorna e în căsuță', async () => {
      const before = (await readRun(app, runId)).state?.status
      expect(before, 'rularea aleasă este încă activă la Quit').toBe('running')
      const historyBefore = (await history(app, a.w)).map(row => row.runId)
      expect(historyBefore).toEqual([runId])
      const draftBefore = await composerInput(app).inputValue()
      expect(draftBefore).toBe(ciorna)
      const beforeLaunch = await observeLaunch(beforeSha256)
      const launchBefore = app.runId
      const quitRequestedAt = Date.now()
      await app.quitWithConfirmation()
      const quitCompletedAt = Date.now()
      const { sha256: afterSha256 } = await installerHashes(app.exe)
      expect(afterSha256).toBe(beforeSha256)
      await app.restart()
      expect(app.runId).not.toBe(launchBefore)
      await openConversation(app, a.w)
      expect((await readRun(app, runId)).state?.status, 'aceeași rulare este întreruptă după Quit').toBe('interrupted')
      await expect(composerInput(app)).toHaveValue(ciorna)
      const logPath = path.join(app.profileRoot, 'live', 'logs', 'main.log')
      let schedulerWitness: ReturnType<typeof postQuitResumeWitness> = { sweeps: [], lines: [] }
      await expect.poll(async () => {
        const log = await readFile(logPath, 'utf8').catch(error => {
          if (error.code === 'ENOENT') return ''
          throw error
        })
        schedulerWitness = postQuitResumeWitness(log, app.startedAt)
        return schedulerWitness.sweeps.length
      }, { message: 'Două treceri ale planificatorului pentru proiectul local după repornire', timeout: 180_000, intervals: [500, 1000] }).toBe(2)
      const historyAfter = (await history(app, a.w)).map(row => row.runId)
      expect(historyAfter, 'planificatorul nu a pornit o rulare succesoare').toEqual(historyBefore)
      const recovered = (await readRun(app, runId)).state
      const after = recovered?.status
      const handoffRunId = recovered?.recovery?.handoffRunId ?? null
      expect(after, 'rularea rămâne întreruptă după trecerea planificatorului').toBe('interrupted')
      expect(handoffRunId).toBeNull()
      await expect(composerInput(app)).toHaveValue(ciorna)
      await expect.poll(() => a.stopVizibil()).toBe(false)
      const casuta = await composerInput(app).inputValue()
      const observedAt = Date.now()
      const capture = await fa(app, k3CaptureName)
      const { sha256: capturedExeSha256 } = await installerHashes(app.exe)
      expect(capturedExeSha256).toBe(afterSha256)
      const afterLaunch = await observeLaunch(afterSha256)
      const checkoutAfter = captureCheckoutStamp()
      expect(checkoutAfter.commit).toBe(checkoutBefore.commit)
      const o = {
        runId, before, after, launchBefore, launchAfter: app.runId,
        historyBefore, historyAfter, handoffRunId,
        scheduler: { tenant: k3SchedulerTenant, startedAt: app.startedAt, ...schedulerWitness },
        stop: await a.stopVizibil(),
        workspaceId: a.w.id, conversationId: a.w.conversationId, beforeLaunch, afterLaunch,
        quitRequestedAt, quitCompletedAt, observedAt, checkout: { before: checkoutBefore, after: checkoutAfter },
        draft: { beforeSha256: createHash('sha256').update(draftBefore).digest('hex'),
          afterSha256: createHash('sha256').update(casuta).digest('hex') },
        captureDirectory, capture: capturePngReceipt(k3CaptureName, capture),
      }
      info.annotations.push({ type: 'capturi-K3', description: JSON.stringify(o) })
      expect(o.stop, 'nicio rulare nu mai pare în lucru').toBe(false)
      expect(casuta).toBe(ciorna)
    })
  } finally { await app.stop() }
})

test(k4Title, async ({}, info) => {
  test.setTimeout(8 * 60_000)
  const checkoutBefore = captureCheckoutStamp()
  const { exe, results } = stachetaEnv()
  const captureDirectory = path.relative(results, info.outputDir).split(path.sep).join('/')
  const { sha256: beforeSha256 } = await installerHashes(exe)
  const internet = new Internet()
  const proxy = await internet.porneste()
  const vechi = { HTTPS_PROXY: mediu.HTTPS_PROXY, HTTP_PROXY: mediu.HTTP_PROXY, NO_PROXY: mediu.NO_PROXY }
  // Aplicația de test moștenește mediul la pornire; legăturile locale nu trec prin proxy.
  Object.assign(mediu, { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1' })
  try {
    const app = await StachetaApp.launch()
    try {
      expect(app.exe).toBe(exe)
      const a = new Atelier(app, 'claude-code', 'K4')
      const observaPornirea = async (selection: K4Selection, exeSha256: string) => {
        const { testMode, pid, runId, version, homeReadyAtEpochMs } = await app.pulse()
        return { pid: app.pid, runId: app.runId, startedAt: app.startedAt, exeSha256,
          pulse: { testMode, pid, runId, version, homeReadyAtEpochMs }, selection }
      }
      const verificaConversatia = async () => {
        const { id, conversationId } = a.w
        await expect(app.page).toHaveURL(url => url.searchParams.get('workspaceId') === id
          && url.searchParams.get('conversationId') === conversationId)
        const bara = app.page.getByTestId('sidebar-project-focus')
        await expect(bara).toHaveAttribute('data-workspace-id', id)
        const selectata = bara.locator(`[data-codevalanche-sidebar-row=${JSON.stringify(conversationId)}][aria-current="page"]`)
        await expect(selectata).toBeVisible()
        const url = new URL(app.page.url())
        return { bara, selection: {
          workspaceId: url.searchParams.get('workspaceId'),
          conversationId: url.searchParams.get('conversationId'),
          sidebarWorkspaceId: await bara.getAttribute('data-workspace-id'),
          sidebarConversationId: await selectata.getAttribute('data-codevalanche-sidebar-row'),
          sidebarCurrent: await selectata.getAttribute('aria-current'),
        } }
      }

      const before = await pas(info, app, 'Ai un proiect cu o conversație', 'Conversația e în bara din stânga', async () => {
        await a.proiect({ 'README.md': '# Proiect de proba\n' }, undefined, { selecteazaAgentul: false })
        const { selection } = await verificaConversatia()
        return observaPornirea(selection, beforeSha256)
      })
      await pas(info, app, 'Rețeaua cade, închizi și pornești aplicația', 'Aplicația pornește și aceeași conversație se deschide', async () => {
        internet.taie()
        await app.restart()
        await expect(app.page.getByTestId(ids.sidebar)).toBeVisible({ timeout: 30_000 })
        const startupCapture = await fa(app, k4CaptureName.startup)
        await openConversation(app, a.w)
        const { bara, selection } = await verificaConversatia()
        const conversationCapture = await fa(app, k4CaptureName.conversation)
        const { sha256: afterSha256 } = await installerHashes(app.exe)
        const after = await observaPornirea(selection, afterSha256)
        const checkoutAfter = captureCheckoutStamp()
        expect(checkoutAfter.commit).toBe(checkoutBefore.commit)
        info.annotations.push({ type: 'capturi-K4', description: JSON.stringify({
          bara: (await bara.innerText()).slice(0, 800), gazde: [...new Set(internet.gazde)],
          offline: { ...k4OfflineWitness(before, after, startupCapture, conversationCapture),
            captureDirectory, checkout: { before: checkoutBefore, after: checkoutAfter } },
        }) })
      })
    } finally { await app.stop() }
  } finally {
    for (const [cheie, valoare] of Object.entries(vechi)) {
      if (valoare === undefined) delete mediu[cheie]
      else mediu[cheie] = valoare
    }
    await internet.opreste()
  }
})
