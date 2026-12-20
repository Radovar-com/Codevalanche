import { test, expect } from '../fixtures/installed'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'

test('T032 @P2 — Fiecare probă primește aplicație și profil curat, cu oprire înaintea următorului reset', async ({ app }, info) => {
  const before = await app.pulse()
  expect(before.pid).toBe(app.pid)
  const repo = path.resolve(import.meta.dirname, '../..')
  const result = await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--experimental-test-module-mocks', '--test', '--test-concurrency=1', path.join(repo, 'teste/contracte/fixture-lifecycle.test.mjs')], { cwd: repo, windowsHide: true, timeout: 30_000 })
  await info.attach('Contractul lifecycle fără aplicație suplimentară', { body: Buffer.from(result.stdout), contentType: 'text/plain' })
  const after = await app.pulse()
  expect(after.pid).toBe(before.pid)
})
