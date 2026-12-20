import { defineConfig } from '@playwright/test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { parsePlaylist } from './lib/playlist.mjs'
import { selectedLaneRows } from './lib/lanes.mjs'
import { runEnvironment } from './lib/report-files.mjs'

const run = runEnvironment()
const rows = parsePlaylist(readFileSync(path.join(import.meta.dirname, 'PLAYLIST.md'), 'utf8'))
const selected = selectedLaneRows(rows, run)
const require = createRequire(import.meta.url)

export default defineConfig({
  testDir: path.join(import.meta.dirname, 'specs'),
  testMatch: selected.map((row: { id: string }) => `**/${row.id}.spec.ts`),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  outputDir: path.join(run.stage, 'playwright-output'),
  preserveOutput: 'always',
  metadata: { tools: { playwright: require('@playwright/test/package.json').version, playwrightCore: require('playwright-core/package.json').version, node: process.version }, runId: run.runId, set: run.set },
  reporter: [
    ['html', { outputFolder: path.join(run.report, 'playwright'), open: 'never' }],
    [path.join(import.meta.dirname, 'reporters/romanian.ts'), { listOnly: process.argv.some(arg => arg === '--list' || arg.startsWith('--list=')) }],
  ],
  // CDP attaches to the installed application's existing context. Never create
  // a webServer, browser recording context, dev URL or port3000 fallback.
  use: { trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 15_000, navigationTimeout: 30_000 },
})
