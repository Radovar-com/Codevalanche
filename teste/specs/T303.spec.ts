import { test, expect } from '@playwright/test'
import path from 'node:path'
import { resolvePowerShellHost } from '../lib/windows-powershell-hosts'
import { runEnvironment } from '../lib/report-files.mjs'

test('T303 @P2 — Gazdele PowerShell instalate se rezolvă fără PATH-ul Codex', async () => {
  const env = { ...process.env, PATH: '' }
  for (const major of [5, 7] as const) {
    const host = resolvePowerShellHost(major, env, runEnvironment().profileRoot)
    expect(path.isAbsolute(host)).toBe(true)
    expect(path.basename(host).toLowerCase()).toBe(major === 5 ? 'powershell.exe' : 'pwsh.exe')
  }
})
