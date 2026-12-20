import { test as base, expect, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { writeFile, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { InstalledApp } from '../lib/installed-app.ts'
import { assertOwnedPulse } from '../lib/installed-guard.mjs'
import { collectApplicationJournal, collectNativeRunFailureWitness, ensureRunStage, assertPlainPath } from '../lib/report-files.mjs'
import { redactEvidence } from '../lib/report.mjs'
import { seedBaseline } from '../lib/user-journeys.ts'
import { needsBaselineCli } from '../lib/lanes.mjs'
import { isSimulatedMission } from '../lib/playlist.mjs'
import { stageMissionScenario } from '../lib/mission-scenario.mjs'

type TestFixtures = { app: InstalledApp }

async function bounded<T>(operation: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds) })]) }
  finally { if (timer) clearTimeout(timer) }
}

class EvidenceCapture {
  private active: { page: Page; context: BrowserContext; video: string; trace: string; tracing: boolean; recording: boolean } | null = null
  private closing: Promise<void> | null = null
  private segment = 0
  readonly warnings: string[] = []
  private app: InstalledApp
  private info: TestInfo
  private id: string
  constructor(app: InstalledApp, info: TestInfo, id: string) { this.app = app; this.info = info; this.id = id }

  async start(page: Page) {
    const pulse = await this.app.beginTest(this.id)
    assertOwnedPulse(pulse, { runId: this.app.runId, pid: this.app.pid, profile: path.basename(this.app.profileRoot) })
    const sha256 = (this.app as InstalledApp & { readonly sha256?: string }).sha256
    if (!sha256 || !/^[a-f0-9]{64}$/iu.test(sha256)) throw new Error('Instanța instalată nu a confirmat identitatea fișierului executat.')
    await this.info.attach('installed-app-observed', { body: Buffer.from(JSON.stringify({ exe: this.app.exe, sha256, pid: this.app.pid, runId: this.app.runId, observed: true })), contentType: 'application/json' })
    const part = String(++this.segment).padStart(2, '0')
    const pulseFile = this.info.outputPath(`puls-${part}.json`)
    await assertPlainPath(pulseFile)
    await writeFile(pulseFile, JSON.stringify(redactEvidence(pulse), null, 2) + '\n')
    await this.info.attach(`Puls nativ verificat ${part}`, { path: pulseFile, contentType: 'application/json' })
    const video = this.info.outputPath(`video-${part}.webm`), trace = this.info.outputPath(`trace-${part}.zip`)
    await assertPlainPath(video)
    await assertPlainPath(trace)
    const context = this.app.context
    this.active = { page, context, video, trace, tracing: false, recording: false }
    // snapshots:false avoids network request bodies/headers and DOM snapshots
    // that could contain authentication material. Dedicated screenshots/actions
    // still provide a useful standard Playwright trace for these Guest probes.
    await context.tracing.start({ screenshots: true, snapshots: false, sources: false })
    this.active.tracing = true
    if (!page.screencast?.start) throw new Error('Playwright instalat nu oferă captura video necesară probei.')
    await page.screencast.start({ path: video, size: { width: 1280, height: 800 } })
    this.active.recording = true
    await assertPlainPath(this.info.outputPath(`initial-${part}.png`))
    await page.screenshot({ path: this.info.outputPath(`initial-${part}.png`), timeout: 5_000 })
    await this.info.attach(`Ecran inițial ${part}`, { path: this.info.outputPath(`initial-${part}.png`), contentType: 'image/png' })
  }

  async stop() {
    if (this.closing) return this.closing
    const active = this.active
    this.active = null
    if (!active) return
    this.closing = (async () => {
      try {
        if (!active.page.isClosed()) {
          const screenshot = this.info.outputPath(`final-${String(this.segment).padStart(2, '0')}.png`)
          await assertPlainPath(screenshot)
          await active.page.screenshot({ path: screenshot, timeout: 5_000 })
          await this.info.attach('Ecran final', { path: screenshot, contentType: 'image/png' })
        }
      } catch { this.warnings.push('Ecranul final nu mai este disponibil după închiderea ferestrei.') }
      if (active.recording) {
        try { await bounded(active.page.screencast.stop(), 7_000, 'Captura video nu s-a încheiat.') }
        catch { this.warnings.push('Oprirea capturii video nu a putut fi confirmată după deconectare.') }
      }
      if (active.tracing) {
        try { await assertPlainPath(active.trace); await bounded(active.context.tracing.stop({ path: active.trace }), 7_000, 'Urma nu s-a încheiat.') }
        catch { this.warnings.push('Urma Playwright nu a putut fi încheiată după deconectare.') }
      }
      for (const [name, file, contentType] of [['Video', active.video, 'video/webm'], ['Trace Playwright', active.trace, 'application/zip']] as const) {
        try {
          if ((await stat(file)).size > 0) await this.info.attach(name, { path: file, contentType })
          else this.warnings.push(`${name}: fișierul capturii este gol.`)
        } catch { this.warnings.push(`${name}: fișierul capturii nu este disponibil.`) }
      }
    })()
    try { await this.closing } finally { this.closing = null }
  }
}

export const test = base.extend<TestFixtures>({
  app: [async ({}, use, info) => {
    const run = await ensureRunStage()
    const id = path.basename(info.file).match(/^(T\d{3,})\.spec\./u)?.[1]
    if (!id) throw new Error('Proba nu are un cod de playlist stabil.')
    const repo = path.resolve(import.meta.dirname, '../..')
    await new Promise<void>((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(repo, 'teste', 'reset-case.ps1')], {
        cwd: repo, windowsHide: true, timeout: 30_000, env: process.env,
      }, error => { if (error) reject(error); else resolve() })
    })
    const realMission = id === 'T409' && run.set === 'Misiuni' && run.code === id && !run.lane
      && process.env.PLAYLIST_T409_REAL_READY === '1'
      && ['codex', 'claude-code'].includes(process.env.PLAYLIST_T409_REAL_HARNESS ?? '')
    if (isSimulatedMission(id) && !realMission) await stageMissionScenario(run, id)
    const startedAt = Date.now()
    const installedApp = await InstalledApp.launch(realMission ? undefined : id)
    const capture = new EvidenceCapture(installedApp, info, id)
    const stop = () => capture.stop()
    const newPage = async (page: Page) => { if (!installedApp.privateInputActive) await capture.start(page) }
    const resumePrivate = () => newPage(installedApp.page)
    installedApp.events.on('beforeRestart', stop)
    installedApp.events.on('beforeStop', stop)
    installedApp.events.on('page', newPage)
    installedApp.events.on('beforePrivateInput', stop)
    installedApp.events.on('afterPrivateInput', resumePrivate)
    let failure: unknown
    try {
      await capture.start(installedApp.page)
      await seedBaseline(installedApp, !installedApp.missionScenario && needsBaselineCli(id, process.env.PLAYLIST_LANE))
      await installedApp.restart()
      await use(installedApp)
    } catch (error) { failure = error }
    const bodySucceeded = !failure && info.status === 'passed'
    if (!bodySucceeded) {
      try {
        await bounded((async () => {
          const witness = await collectNativeRunFailureWitness({ profileRoot: run.profileRoot, runId: run.runId,
            testId: id, pid: installedApp.pid, startedAt, finishedAt: Date.now() })
          capture.warnings.push(...witness.warnings)
          const file = path.resolve(info.outputPath('native-run-failure.json'))
          const relative = path.relative(path.resolve(run.stage), file)
          if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('native_witness_destination_refused')
          await assertPlainPath(file)
          await writeFile(file, JSON.stringify(witness, null, 2) + '\n', { flag: 'wx' })
          await info.attach('Starea nativă la eșec, fără conținutul conversației', { path: file, contentType: 'application/json' })
        })(), 4_000, 'Colectarea fragmentului nativ nu s-a încheiat în intervalul permis.')
      } catch {
        capture.warnings.push('Fragmentul nativ al rulării nu a putut fi colectat în siguranță înainte de cleanup.')
      }
      const snapshot = info.outputPath('lifecycle-before-cleanup.json')
      await assertPlainPath(snapshot)
      await writeFile(snapshot, JSON.stringify({ ...installedApp.lifecycleSnapshot(), nativeFailure: installedApp.nativeFailureHints() }, null, 2))
      await info.attach('Starea procesului înainte de cleanup', { path: snapshot, contentType: 'application/json' })
    }
    // Finish potentially slow capture IO outside the native-stop timeout.
    // beforeStop remains attached and idempotent, including internal restarts.
    try { await capture.stop() }
    catch (error) { failure = failure ? new AggregateError([failure, error], 'Proba și captura dovezilor au eșuat.') : error }
    // Finish the owned process before harvesting its final journal. The next
    // test cannot reset live until this fixture's teardown has completed.
    try { await bounded(installedApp.stop(), 40_000, 'Aplicația deținută de probă nu s-a oprit în intervalul permis.') }
    catch (error) {
      if (bodySucceeded) info.annotations.unshift({ type: 'observed', description: 'Pașii probei au reușit, dar oprirea curată a aplicației nu a fost confirmată. Eroarea originală și jurnalul sunt păstrate.' })
      failure = failure ? new AggregateError([failure, error], 'Proba și oprirea aplicației au eșuat.') : error
    }
    if (failure || !bodySucceeded) {
      const snapshot = info.outputPath('lifecycle-after-cleanup.json')
      await assertPlainPath(snapshot)
      await writeFile(snapshot, JSON.stringify({ ...installedApp.lifecycleSnapshot(), nativeFailure: installedApp.nativeFailureHints() }, null, 2))
      await info.attach('Starea procesului după cleanup', { path: snapshot, contentType: 'application/json' })
    }
    try {
      await capture.stop()
      const journal = await collectApplicationJournal({ profileRoot: run.profileRoot, runId: run.runId, testId: id, startedAt, finishedAt: Date.now() })
      capture.warnings.push(...journal.warnings)
      const file = info.outputPath('aplicatie.json')
      await assertPlainPath(file)
      await writeFile(file, JSON.stringify(journal, null, 2) + '\n')
      await info.attach('Jurnalul aplicației din probă', { path: file, contentType: 'application/json' })
      await info.attach('evidence-status', { body: Buffer.from(JSON.stringify({ warnings: capture.warnings })), contentType: 'application/json' })
    } catch (error) { failure = failure ? new AggregateError([failure, error], 'Proba și colectarea dovezilor au eșuat.') : error }
    finally {
      installedApp.events.off('beforeRestart', stop)
      installedApp.events.off('beforeStop', stop)
      installedApp.events.off('page', newPage)
      installedApp.events.off('beforePrivateInput', stop)
      installedApp.events.off('afterPrivateInput', resumePrivate)
    }
    if (failure) throw failure
  }, { timeout: 120_000 }],
  page: async ({ app }, use) => { await use(app.page) },
  context: async ({ app }, use) => { await use(app.context) },
})

export { expect }
