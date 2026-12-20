import assert from 'node:assert/strict'
import test from 'node:test'
import * as guard from '../lib/installed-guard.mjs'
const { assertInstalledExecutable, assertOwnedPulse } = guard

test('pulsul valid al skeletonului nu admite documentul înainte de navigarea Studio', () => {
  const identity = { pid: 123, runId: 'admission-fixture' }
  const pulse = { schema: 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1', testMode: true, profile: 'creator-desktop-test', ...identity }
  for (const document of [
    { url: 'tauri://localhost/studio-skeleton.html', readyState: 'complete' },
    { url: 'http://127.53.1.2:34201/studio', readyState: 'loading' },
    { url: 'http://example.invalid:34201/studio', readyState: 'complete' },
  ]) assert.throws(() => assertOwnedPulse(pulse, identity, document), /documentul Studio/)
  assertOwnedPulse(pulse, identity, { url: 'http://127.53.1.2:34201/studio?workspaceId=fixture', readyState: 'interactive' })
})

test('nu lansează EXE fără capabilitate ori din target/dist al sursei', () => {
  const roots = ['C:\\Users\\Test\\AppData\\Local\\Programs']
  const exe = roots[0] + '\\Codevalanche\\Codevalanche.exe'
  assert.throws(() => assertInstalledExecutable(exe, Buffer.from('old build'), roots), /modul de test/)
  const supported = Buffer.from('CODEVALANCHE_PLAYLIST_TEST_MODE_V1')
  assert.throws(() => assertInstalledExecutable('C:\\repo\\target\\Codevalanche.exe', supported, roots), /instalat/)
  assertInstalledExecutable(exe, supported, roots)
})

test('ieșirea cu eroare sau semnal nu reprezintă un Close reușit', () => {
  guard.assertCleanExit({ code: 0, signal: null })
  for (const value of [{ code: 1, signal: null }, { code: null, signal: 'SIGTERM' }, { code: null, signal: null }]) {
    assert.throws(() => guard.assertCleanExit(value), /anormal/)
  }
})

test('instalarea izolată cere dovada NSIS legată de executabilul exact', () => {
  const exe='C:\\profile\\creator-desktop-test\\installed\\Codevalanche.exe';const hash='a'.repeat(64)
  const receipt={schema:'codevalanche-playlist-test-install@1',installed:true,installIdentity:'rehearsal',exe,sha256:hash,installerSha256:'b'.repeat(64)}
  guard.assertTestInstallReceipt(exe,hash,receipt)
  for(const wrong of [{installed:false},{exe:'C:\\repo\\target\\Codevalanche.exe'},{sha256:'c'.repeat(64)},{installIdentity:'production'}]){
    assert.throws(()=>guard.assertTestInstallReceipt(exe,hash,{...receipt,...wrong}),/instal/)
  }
})

test('robotul refuză alt PID, rulare, profil sau instanță normală înainte de UI', () => {
  const identity = { pid: 123, runId: 'fixture-001' }
  const pulse = { schema: 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1', testMode: true, profile: 'creator-desktop-test', ...identity }
  assertOwnedPulse(pulse, identity)
  for (const wrong of [{ pid: 124 }, { runId: 'other' }, { testMode: false }, { profile: 'creator-desktop' }]) {
    assert.throws(() => assertOwnedPulse({ ...pulse, ...wrong }, identity), /instanța de test/)
  }
})

test('profile startup refusal carries only the bounded native receipt', () => {
  const receipt = 'playlist_profile_io phase=read_dir_entry kind=NotFound raw_os_error=3 path_class=webview'
  const message = guard.describePlaylistStartupRefusal({ code: 2, signal: null, refusal: 'playlist_profile_unavailable',
    stderrTail: `PRIVATE_DIAGNOSTIC_SENTINEL\r\n${receipt}\r\nplaylist_profile_unavailable\r\n` })
  assert.match(message, /exit=2, semnal=null, refuz=playlist_profile_unavailable/u)
  assert.ok(message.includes(receipt))
  assert.doesNotMatch(message, /PRIVATE_DIAGNOSTIC_SENTINEL/u)
})

test('profile startup refusal drops incomplete, malformed and out-of-window receipts', () => {
  const receipt = 'playlist_profile_io phase=entry_metadata kind=Uncategorized raw_os_error=32 path_class=profile_descendant'
  const startup = { code: 2, signal: null, refusal: 'playlist_profile_unavailable' }
  for (const stderrTail of [receipt, `${receipt} path=C:/secret\n`, `${receipt}\n${'x'.repeat(4096)}`,
    receipt.replace('entry_metadata', 'foreign_phase') + '\n', receipt.replace('profile_descendant', 'foreign_class') + '\n',
    receipt.replace('Uncategorized', 'A'.repeat(41)) + '\n', receipt.replace('=32', '=2147483648') + '\n',
    receipt.replace('=32', '=-2147483649') + '\n', receipt.replace('=32', '=3.2') + '\n']) {
    assert.doesNotMatch(guard.describePlaylistStartupRefusal({ ...startup, stderrTail }), /playlist_profile_io|C:\/secret/u)
  }
  const signed = receipt.replace('=32', '=-2147483648')
  const message = guard.describePlaylistStartupRefusal({ ...startup, stderrTail: `${receipt}\n${signed}\n` })
  assert.ok(message.includes(signed))
  assert.ok(!message.includes(receipt))
  assert.doesNotMatch(guard.describePlaylistStartupRefusal({ ...startup, refusal: 'playlist_instance_running', stderrTail: `${receipt}\n` }), /playlist_profile_io/u)
})
