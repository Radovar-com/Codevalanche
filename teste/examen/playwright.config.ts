import { defineConfig } from '@playwright/test'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'

// Examenul agenților (27 nov 2026): aceeași pornire și aceleași variabile ca drumurile (STACHETA_EXE, STACHETA_APPDATA,
// STACHETA_REZULTATE, STACHETA_VERSIUNE). O sarcină = un test; nimic nu se reîncearcă, nota e a primei încercări.
const results = getEnvironment().STACHETA_REZULTATE ?? path.join(import.meta.dirname, '.rezultate-fara-runner')

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: ['examen.spec.ts'],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 20 * 60_000,
  expect: { timeout: 15_000 },
  outputDir: path.join(results, 'dovezi'),
  preserveOutput: 'always',
  reporter: [['json', { outputFile: path.join(results, 'playwright.json') }], ['list']],
  use: { trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 },
})
