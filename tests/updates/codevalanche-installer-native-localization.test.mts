import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const enabled = process.platform === 'win32' && process.env.CODEVALANCHE_INSTALLER_LOCALES_NATIVE === '1'

test('native en/ro/ar installer language, RTL, path direction and screenshots', {
  skip: enabled ? false : 'NERULAT: requires Windows, NSIS and CODEVALANCHE_INSTALLER_LOCALES_NATIVE=1 in a disposable VM',
  timeout: 600_000,
}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codevalanche-installer-languages-'))
  const run = (program: string, args: string[]) => {
    const result = spawnSync(program, args, { encoding: 'utf8', windowsHide: false, timeout: 180_000 })
    assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error))
  }
  for (const locale of ['en', 'ro', 'ar']) {
    const out = path.join(root, locale)
    run(process.execPath, ['scripts/build-codevalanche-installer-preview.mjs', '--locale', locale, '--out', out])
    const shots = path.resolve('audit', 'ASTRA-48-shots', locale)
    run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/shoot-codevalanche-installer-preview.ps1',
      '-Setup', path.join(out, 'Codevalanche-Preview_0.2.0_x64-setup.exe'), '-OutDir', shots,
      '-InstallDir', path.join(root, `installed-${locale}`), '-ExpectedLocale', locale, '-Fresh', '-Uninstall', '-TabShots', '6'])
    assert.ok(fs.statSync(path.join(shots, '01-ready.png')).size > 0)
    assert.ok(fs.statSync(path.join(shots, '03-installed.png')).size > 0)
  }
})
