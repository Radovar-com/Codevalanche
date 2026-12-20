import { defineConfig } from '@playwright/test'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'

// Probele care strică intenționat (27 nov 2026), pe EXE-ul instalat pornit în modul de test pe un profil izolat.
// Aceeași pornire și aceleași variabile ca drumurile; chitanța o citește teste/drumuri/poarta.mjs.
const results = getEnvironment().STACHETA_REZULTATE ?? path.join(import.meta.dirname, '.rezultate-fara-runner')

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: ['sabotaj-*.spec.ts'],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 40 * 60_000,
  expect: { timeout: 15_000 },
  outputDir: path.join(results, 'dovezi'),
  preserveOutput: 'always',
  reporter: [['json', { outputFile: path.join(results, 'playwright.json') }], ['list']],
  use: { trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 },
})
