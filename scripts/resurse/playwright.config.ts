import { defineConfig } from '@playwright/test'
import path from 'node:path'

export default defineConfig({
  testDir: '.', testMatch: 'idle.spec.ts', workers: 1, retries: 0,
  timeout: 150 * 60_000, expect: { timeout: 15_000 },
  outputDir: path.join(process.env.STACHETA_REZULTATE!, 'results'),
  reporter: 'list',
  use: { video: 'off', trace: 'off', screenshot: 'off', actionTimeout: 20_000 },
})
