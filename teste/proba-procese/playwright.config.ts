import { defineConfig } from '@playwright/test'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'

// P13 T4: pornit numai de Proba-Procese.ps1 (copia despachetată a instalatorului, profil de probă nou).
const results = getEnvironment().STACHETA_REZULTATE ?? path.join(import.meta.dirname, '.rezultate-fara-runner')

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: ['proba-procese.spec.ts'],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 10 * 60_000,
  outputDir: path.join(results, 'dovezi'),
  preserveOutput: 'always',
  reporter: [['json', { outputFile: path.join(results, 'playwright.json') }], ['list']],
  use: { trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 },
})
