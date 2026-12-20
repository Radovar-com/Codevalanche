import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { normalizeQaPackageSources, playlistMissionCliPackage } from '../../scripts/codevalanche-playlist-mission-cli-package.mjs'
import { classifyCodevalancheThirdPartyNoticesDestination } from '../../scripts/release/third-party-notices/codevalanche-desktop-third-party-notices.mjs'

const sourceCommit = 'a'.repeat(40)
const fixtureImage = Buffer.from('MZ fixture CODEVALANCHE_PLAYLIST_MISSION_CLI_V1')
const fileName = 'codevalanche-playlist-mission-cli.exe'

function fixture() {
  const user = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-mission-package-'))
  const profileRoot = path.join(user, 'AppData', 'Roaming', 'creator-desktop-test')
  const repoRoot = path.join(user, 'checkout')
  const slot = sourceCommit + '-' + 'b'.repeat(32)
  const build = path.join(profileRoot, 'build')
  const directory = path.join(build, 'package-overrides', slot, 'missions-cli')
  fs.mkdirSync(directory, { recursive: true })
  fs.mkdirSync(repoRoot)
  fs.symlinkSync(build, path.join(repoRoot, '.playlist-build'), 'junction')
  fs.writeFileSync(path.join(directory, fileName), fixtureImage, { flag: 'wx' })
  const sha256 = createHash('sha256').update(fixtureImage).digest('hex')
  fs.writeFileSync(path.join(directory, 'manifest.json'),
    JSON.stringify({ schema: 'playlist.mission-cli-package.v1', sourceCommit, sha256 }), { flag: 'wx' })
  const env = { CODEVALANCHE_PLAYLIST_BUILD: '1', CODEVALANCHE_PLAYLIST_MISSION_PACKAGE_ID: slot, USERPROFILE: user }
  return { directory, sha256, slot, options: { repoRoot, sourceCommit, env, rehearsal: true, installIdentity: 'rehearsal',
    profileSettings: { schema: 1, profileRoot } } }
}

test('a production build cannot opt in to the QA fixture', () => {
  assert.equal(playlistMissionCliPackage({ env: {} }), null)
  assert.throws(() => playlistMissionCliPackage({ env: { CODEVALANCHE_PLAYLIST_MISSION_PACKAGE_ID: 'set' },
    rehearsal: false, installIdentity: 'production' }), /requires_private_rehearsal/u)
})

test('the exact simulated Rust helper is classified for installer notices', () => {
  assert.equal(classifyCodevalancheThirdPartyNoticesDestination('resources/' + fileName), 'rust-host')
  assert.equal(classifyCodevalancheThirdPartyNoticesDestination('resources/unknown-helper.exe'), null)
})

test('only the two QA override resources are normalized before NSIS sees their source paths', () => {
  const directory = path.join(os.tmpdir(), 'qa-mission-checkout', 'desktop', 'src-tauri')
  const prefix = '../../.playlist-build/package-overrides/' + sourceCommit + '-' + 'a'.repeat(32)
  const bridge = prefix + '/claude-permission-bridge-package/codevalanche-claude-permission-bridge.exe'
  const mission = prefix + '/missions-cli/' + fileName
  const result = normalizeQaPackageSources({
    [bridge]: 'codevalanche-claude-permission-bridge.exe',
    [mission]: 'resources/' + fileName,
    '../../public/logo.svg': 'resources/logo.svg',
  }, directory)
  assert.deepEqual(result, {
    [path.resolve(directory, bridge)]: 'codevalanche-claude-permission-bridge.exe',
    [path.resolve(directory, mission)]: 'resources/' + fileName,
    '../../public/logo.svg': 'resources/logo.svg',
  })
})

test('the rehearsal resource and compile-time hash use the same verified helper', { skip: process.platform !== 'win32' }, () => {
  const { options, directory, slot, sha256 } = fixture()
  assert.deepEqual(playlistMissionCliPackage(options), {
    sha256, source: '../../.playlist-build/package-overrides/' + slot + '/missions-cli/' + fileName,
    destination: 'resources/' + fileName,
  })
  fs.appendFileSync(path.join(directory, fileName), 'changed')
  assert.throws(() => playlistMissionCliPackage(options), /image_mismatch/u)
  assert.throws(() => playlistMissionCliPackage({ ...options, sourceCommit: 'f'.repeat(40) }), /source_mismatch/u)
})
