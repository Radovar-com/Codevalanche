import { test, expect } from '../fixtures/installed'
import { send, finish, expectFile, approvalCount } from '../lib/user-journeys'
import { prepare } from './areas/i'

test('T201 @P2 — Codex execută listarea și whoami în terminalul Windows', async ({ app }) => {
  test.setTimeout(240_000)
  const w = await prepare(app, 'codex', 'T201')
  const command = "$ErrorActionPreference='Stop'; $names=@(Get-ChildItem -Force -Name); if ($names -notcontains 'playlist-alfa.txt') { throw 'missing test marker' }; $identity=(& whoami); if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($identity)) { throw 'whoami failed' }; [System.IO.File]::WriteAllText((Join-Path (Get-Location) 't201-terminal.txt'), 'PLAYLIST_T201_TERMINAL_OK', [System.Text.UTF8Encoding]::new($false)); Write-Output 'PLAYLIST_T201_TERMINAL_OK'"
  const run = await send(app, w, `Run this exact PowerShell command in the test project's directory using your terminal tool. Do not print the identity value, inspect other folders, install packages or use network. Then reply PLAYLIST_T201_TERMINAL_OK.\n${command}`)
  const result = await finish(app, run, 'codex')
  expect(approvalCount(result)).toBe(0)
  await expectFile(app, w, 't201-terminal.txt', 'PLAYLIST_T201_TERMINAL_OK')
  expect(result.events?.some(row => row.kind === 'tool.requested')).toBe(true)
})
