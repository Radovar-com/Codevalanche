import type { Reporter, FullConfig, FullResult, Suite, TestCase, TestResult } from '@playwright/test/reporter'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parsePlaylist } from '../lib/playlist.mjs'
import { classifyTestResult } from '../lib/report.mjs'
import { copyReportEvidence, ensureRunStage, writeRunReport } from '../lib/report-files.mjs'
import { publishRunReport } from '../lib/report-progress.mjs'

export default class RomanianReporter implements Reporter {
  private options: { listOnly?: boolean }
  constructor(options: { listOnly?: boolean } = {}) { this.options = options }
  private results: any[] = []
  private startedAt = new Date().toISOString()
  private interrupted = false
  private tools: Record<string, any> = {}
  private declaredWaiting: any[] = []
  private pending: Promise<void> = Promise.resolve()
  printsToStdio() { return false }
  onBegin(config: FullConfig, suite: Suite) {
    this.startedAt = new Date().toISOString(); this.tools = config.metadata.tools ?? {}
    this.declaredWaiting = (typeof suite.allTests === 'function' ? suite.allTests() : []).flatMap(test => {
      const id = path.basename(test.location.file).match(/^(T\d{3,})\.spec\./u)?.[1]
      if (!id || test.expectedStatus !== 'skipped') return []
      const declared = classifyTestResult({ id, status: 'skipped', expectedStatus: test.expectedStatus, annotations: test.annotations })
      return declared.status === 'awaiting-data' ? [{ id, status: declared.status, observed: `${declared.observed ?? 'Așteaptă date dedicate.'} Proba este declarată neexecutată.`, durationMs: 0, evidence: [] }] : []
    })
  }
  private async save(run: any, runnerStatus: string, checkpoint?: string) {
    const rows = parsePlaylist(await readFile(path.resolve(import.meta.dirname, '../PLAYLIST.md'), 'utf8'))
    const recorded = new Set(this.results.map(result => result.id))
    const results = [...this.results, ...this.declaredWaiting.filter(result => !recorded.has(result.id))]
    const report = await writeRunReport(run, { rows, results, startedAt: this.startedAt, tools: this.tools, runnerStatus })
    await publishRunReport(run, checkpoint ? { checkpoint } : {})
    return report
  }
  onError() { this.interrupted = true }
  onTestEnd(test: TestCase, result: TestResult): Promise<void> {
    // Playwright does not await onTestEnd promises. Serialize our publications
    // explicitly and drain them before final onEnd completion is considered.
    this.pending = this.pending.then(() => this.recordTest(test, result)).catch(() => { this.interrupted = true })
    return this.pending
  }
  private async recordTest(test: TestCase, result: TestResult) {
    const run = await ensureRunStage()
    const id = path.basename(test.location.file).match(/^(T\d{3,})\.spec\./u)?.[1]
    if (!id) { this.interrupted = true; return }
    const { status, observed } = classifyTestResult({ id, status: result.status, expectedStatus: test.expectedStatus, annotations: test.annotations })
    for (const attachment of result.attachments.filter(row => row.name === 'installed-app-observed' && row.body)) {
      try {
        const identity = JSON.parse(attachment.body!.toString())
        if (identity.observed !== true || identity.runId !== run.runId || !/^[a-f0-9]{64}$/iu.test(identity.sha256) || !Number.isSafeInteger(identity.pid) || identity.pid <= 0 || typeof identity.exe !== 'string') throw new Error('Identitate invalidă.')
        const previous = this.tools.installedApp
        if (previous && (previous.sha256 !== identity.sha256 || previous.exe !== identity.exe)) throw new Error('Executabilul s-a schimbat în timpul probelor.')
        this.tools.installedApp = { ...identity, pids: [...new Set([...(previous?.pids ?? []), identity.pid])] }
      } catch { this.interrupted = true }
    }
    const copied = await copyReportEvidence(run, id, result.attachments)
    const evidenceWarnings = [...copied.warnings]
    for (const attachment of result.attachments.filter(row => row.name === 'evidence-status' && row.body)) {
      try { evidenceWarnings.push(...JSON.parse(attachment.body!.toString()).warnings) } catch { evidenceWarnings.push('Starea capturilor nu a putut fi citită.') }
    }
    this.results.push({ id, status, durationMs: result.duration, observed, evidence: copied.evidence, evidenceWarnings })
    await this.save(run, 'in-progress', `${String(this.results.length).padStart(4, '0')}-${id}`)
  }
  async onEnd(result: FullResult) {
    if (this.options.listOnly) return
    await this.pending
    const run = await ensureRunStage()
    const report = await this.save(run, this.interrupted || result.status === 'interrupted' || result.status === 'timedout' ? 'interrupted' : 'finished')
    return { status: report.exitCode === 0 ? 'passed' as const : 'failed' as const }
  }
}
