import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

test('pe Windows, cele 14 probe de robustețe sunt colectate fără flag manual', { skip: process.platform !== 'win32' }, () => {
  const repo = path.resolve(import.meta.dirname, '../..')
  const root = JSON.parse(fs.readFileSync(path.join(repo, 'teste/local-settings.json'), 'utf8')).profileRoot
  const env = { ...process.env, APPDATA: path.dirname(root), PLAYLIST_RUN_ID: 'contract-h-list', PLAYLIST_PROFILE_ROOT: root,
    PLAYLIST_SET: 'Tot', PLAYLIST_STAGE_DIR: path.join(root, 'artifacts/contract-h-list'), FORCE_COLOR: '0', CODEVALANCHE_PLAYLIST_H_READY: '' }
  const output = execFileSync(process.execPath, [path.join(repo, 'node_modules/@playwright/test/cli.js'), 'test', '--config', path.join(repo, 'teste/playwright.config.ts'), '--list', '--reporter=json'],
    { cwd: repo, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  const report = JSON.parse(output)
  assert.deepEqual(report.errors, [])
  const cases = []
  function visit(suite) {
    for (const spec of suite.specs ?? []) if (/T(?:18[1-9]|19[0-4])\.spec\.ts$/u.test(spec.file)) cases.push(...spec.tests)
    for (const child of suite.suites ?? []) visit(child)
  }
  for (const suite of report.suites) visit(suite)
  assert.equal(cases.length, 14)
  for (const item of cases) assert.equal(item.expectedStatus, 'passed', 'O probă validă pe Windows nu poate fi ocolită printr-un flag manual.')
})
