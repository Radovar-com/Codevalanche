import { defineConfig } from '@playwright/test'
import path from 'node:path'

// Vitrina is only served by the development app.
const port = Number(process.env.VITRINA_PORT ?? 4815)
export default defineConfig({
  testDir: '.',
  // The pieces, and the unworded question card read in each language (it switches the theme itself, so it runs once).
  testMatch: /vitrina(?:-unworded-question)?\.spec\.ts$/,
  snapshotPathTemplate: '{testDir}/aprobate/vitrina/{projectName}/{arg}{ext}',
  outputDir: '../../.cache/vizual-vitrina/rezultate',
  reporter: [['list'], ['html', { outputFolder: '../../.cache/vizual-vitrina/raport', open: 'never' }]],
  workers: 1,
  // A piece without an approved screenshot fails instead of writing its own (approve with --update-snapshots).
  updateSnapshots: 'none',
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: 'disabled', caret: 'hide' } },
  use: { baseURL: `http://127.0.0.1:${port}`, viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', deviceScaleFactor: 1 },
  webServer: {
    command: `node node_modules/next/dist/bin/next dev --webpack -H 127.0.0.1 -p ${port}`,
    url: `http://127.0.0.1:${port}/vitrina`,
    // The first compile of a cold dev server takes longer than Playwright's default minute (as in playwright.config.ts).
    timeout: 180_000,
    reuseExistingServer: false,
    cwd: path.resolve(import.meta.dirname, '../..'),
  },
  projects: [
    { name: 'luminos', use: { colorScheme: 'light' } },
    { name: 'intunecat', use: { colorScheme: 'dark' }, testIgnore: /vitrina-unworded-question\.spec\.ts$/ },
  ],
})
