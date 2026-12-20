import { defineConfig } from '@playwright/test'
import path from 'node:path'
import { runEnvironment } from '../../lib/report-files.mjs'
import { realT409Ready } from './serial-fixture.ts'

const collecting = process.argv.includes('--list')
if (!collecting && !realT409Ready()) throw new Error('T409 real este nerulat până la admiterea în runnerul serial QA.')
const run = collecting ? null : runEnvironment()
const stage = run?.stage ?? import.meta.dirname

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: 'T409.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 480_000,
  forbidOnly: true,
  outputDir: path.join(stage, 't409-real-playwright-output'),
  reporter: run ? [
    ['html', { outputFolder: path.join(run.report, 'playwright'), open: 'never' }],
    [path.join(import.meta.dirname, '../../reporters/romanian.ts')],
  ] : 'list',
})
