import { defineConfig } from '@playwright/test'
import path from 'node:path'

// Drumurile de zi (22 nov 2026), cap-coadă pe EXE-ul instalat, pornit în modul de test pe un profil izolat.
// Peste ștacheta din 8 nov: aceeași pornire (teste/stacheta/aplicatie.ts), aceiași helperi (teste/lib/user-journeys.ts).
const results = process.env.STACHETA_REZULTATE ?? path.join(import.meta.dirname, '.rezultate-fara-runner')

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: ['*.spec.ts'],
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
