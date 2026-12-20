import { defineConfig } from '@playwright/test'
import path from 'node:path'

// Ștacheta de publicare (S2–S5). S1 (instalarea) rulează separat, în Windows Sandbox.
// Pornit numai de C:\Users\dev\Desktop\SampleApp\_stacheta\Ruleaza-Stacheta.ps1.
const results = process.env.STACHETA_REZULTATE ?? path.join(import.meta.dirname, '.rezultate-fara-runner')

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: ['stacheta.spec.ts'],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 20 * 60_000,
  expect: { timeout: 15_000 },
  outputDir: path.join(results, 'dovezi'),
  preserveOutput: 'always',
  reporter: [
    ['json', { outputFile: path.join(results, 'playwright.json') }],
    ['list'],
  ],
  // Atașare CDP la aplicația pornită de noi; fără webServer, fără server de dezvoltare, fără port 3000.
  use: { trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 },
})
