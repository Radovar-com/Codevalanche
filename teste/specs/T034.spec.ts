import { test, expect } from '../fixtures/installed'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'

test('T034 @P2 — Windows PowerShell 5 rezolvă profilul fizic și exportă refuzul unui cod invalid', async ({ app }, info) => {
  const before = await app.pulse()
  const repo = path.resolve(import.meta.dirname, '../..')
  const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(repo, 'teste/contracte/runner-windows-host.ps1')], { cwd: repo, windowsHide: true, timeout: 30_000 })
  await info.attach('Contract Windows PowerShell fără aplicație suplimentară', { body: Buffer.from(result.stdout), contentType: 'text/plain' })
  expect((await app.pulse()).pid).toBe(before.pid)
})
