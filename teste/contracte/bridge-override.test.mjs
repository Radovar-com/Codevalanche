import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { applyPlaylistBridgeOverride } from '../../scripts/codevalanche-playlist-bridge-override.mjs'
import { resolvePlaylistBuildProfile } from '../../scripts/codevalanche-playlist-build-gate.mjs'
import { CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE_PACKAGE as d } from '../../scripts/prepare-codevalanche-engine-host-package.mjs'
import { CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_SOURCE as original } from '../../scripts/codevalanche-desktop-claude-permission-bridge.mjs'

function fixture({ badHash = false, manifestCommit, wrongAlias = false } = {}) {
  const profile = resolvePlaylistBuildProfile({ settings: null }), commit = 'a'.repeat(40)
  const slot = `${commit}-${randomUUID().replaceAll('-', '')}`
  const repoRoot = path.join(profile, 'control', 'contracts', `bridge-override-${randomUUID()}`)
  const packageRoot = path.join(profile, 'build', 'package-overrides', slot, d.outputDirectoryName)
  fs.mkdirSync(repoRoot, { recursive: true }); fs.mkdirSync(packageRoot, { recursive: true })
  fs.symlinkSync(wrongAlias ? repoRoot : path.join(profile, 'build'), path.join(repoRoot, '.playlist-build'), 'junction')
  const bytes = Buffer.from('OWNED CONTRACT FIXTURE; NEVER EXECUTED')
  const manifest = { schema: d.schema, gitSha: manifestCommit ?? commit, exeFile: d.exeFile,
    exeSha256: badHash ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'), builtAt: '2026-11-06T00:00:00.000Z',
    source: { command: 'contract fixture; no Cargo build', crate: d.crate, rustcVersion: 'fixture', workspace: d.workspace.join('/') }, licence: d.licence }
  fs.writeFileSync(path.join(packageRoot, d.exeFile), bytes, { flag: 'wx' })
  fs.writeFileSync(path.join(packageRoot, d.manifestFile), JSON.stringify(manifest) + '\n', { flag: 'wx' })
  // Preserve new contract evidence; no deletions or modification of cached bytes.
  return { repoRoot, sourceCommit: commit, rehearsal: true, installIdentity: 'rehearsal', profileSettings: null,
    env: { ...process.env, APPDATA: path.dirname(profile), CODEVALANCHE_PLAYLIST_BUILD: '1', CODEVALANCHE_PLAYLIST_BRIDGE_PACKAGE_ID: slot },
    resources: { [original]: d.exeFile, 'other-resource': 'unchanged' } }
}

test('ordinary builds without a selector keep the identical resource map', () => {
  const resources = { [original]: d.exeFile }
  assert.equal(applyPlaylistBridgeOverride({ resources, env: {} }), resources)
})
test('a verified owned package replaces exactly the rehearsal bridge resource', () => {
  const f = fixture(), result = applyPlaylistBridgeOverride(f)
  const source = `../../.playlist-build/package-overrides/${f.env.CODEVALANCHE_PLAYLIST_BRIDGE_PACKAGE_ID}/${d.outputDirectoryName}/${d.exeFile}`
  assert.deepEqual(result, { [original]: null, 'other-resource': 'unchanged', [source]: d.exeFile })
  assert.equal(f.resources[original], d.exeFile)
})
test('a selector cannot affect production or choose a foreign slot/source', () => {
  const f = fixture()
  for (const input of [
    { ...f, rehearsal: false }, { ...f, installIdentity: 'production' },
    { ...f, env: { ...f.env, CODEVALANCHE_PLAYLIST_BUILD: '0' } },
    { ...f, env: { ...f.env, CODEVALANCHE_PLAYLIST_BRIDGE_PACKAGE_ID: '../foreign' } },
    { ...f, sourceCommit: 'b'.repeat(40) },
  ]) assert.throws(() => applyPlaylistBridgeOverride(input), /playlist_bridge_override_/u)
})
test('manifest identity, file hashes and the existing build alias are enforced', () => {
  assert.throws(() => applyPlaylistBridgeOverride(fixture({ badHash: true })), /exe_hash_mismatch/u)
  assert.throws(() => applyPlaylistBridgeOverride(fixture({ manifestCommit: 'b'.repeat(40) })), /manifest_identity_mismatch/u)
  assert.throws(() => applyPlaylistBridgeOverride(fixture({ wrongAlias: true })), /build_alias_mismatch/u)
})
