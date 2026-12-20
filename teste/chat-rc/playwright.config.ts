import {defineConfig} from '@playwright/test'
import path from 'node:path'

export default defineConfig({
  testDir:'.',
  testMatch:'proba-chat-rc.spec.ts',
  workers:1,
  retries:0,
  forbidOnly:true,
  timeout:80*60_000,
  expect:{timeout:15_000},
  outputDir:path.join(process.env.STACHETA_REZULTATE!, 'dovezi'),
  reporter:[['list'],['json',{outputFile:path.join(process.env.STACHETA_REZULTATE!, 'playwright.json')}]],
  use:{trace:'off',video:'off',screenshot:'off',actionTimeout:20_000,navigationTimeout:45_000},
})
