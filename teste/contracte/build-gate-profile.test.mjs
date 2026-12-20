import test from 'node:test'
import assert from 'node:assert/strict'
import { resolvePlaylistBuildProfile, resolvePlaylistBuildDistDirectory } from '../../scripts/codevalanche-playlist-build-gate.mjs'

const logical = 'C:\\Users\\fixture\\AppData\\Roaming'
const physical = 'C:\\Users\\fixture\\AppData\\Local\\Packages\\OpenAI.Codex_fixture\\LocalCache\\Roaming\\creator-desktop-test'
const settings = { schema: 1, profileRoot: physical }
const env = { USERPROFILE: 'C:\\Users\\fixture', APPDATA: logical }

test('logical Codex and physical Task Scheduler actors select the same configured test profile and lock', () => {
  assert.equal(resolvePlaylistBuildProfile({ env, settings }), physical)
  assert.equal(resolvePlaylistBuildProfile({ env: { ...env, APPDATA: physical.slice(0, -'\\creator-desktop-test'.length) }, settings }), physical)
  assert.equal(resolvePlaylistBuildDistDirectory({ repoRoot: 'C:\\fixture-repo', env: { ...env, CODEVALANCHE_PLAYLIST_BUILD: '1' }, settings }), `${physical}\\build\\dist`)
  // Explicit fake env/settings never read the real repository's local pointer.
  assert.equal(resolvePlaylistBuildProfile({ env, settings: null }), `${logical}\\creator-desktop-test`)
})

test('a local pointer cannot choose a production profile, another user, an alias or an unreserved leaf', () => {
  for (const invalid of [
    { schema: 2, profileRoot: physical },
    { schema: 1, profileRoot: null },
    { schema: 1, profileRoot: 'C:\\Users\\another\\AppData\\Roaming\\creator-desktop-test' },
    { schema: 1, profileRoot: 'C:\\Users\\fixture\\Documents\\creator-desktop-test' },
    { schema: 1, profileRoot: `${logical}\\creator-desktop\\SampleApp-desktop-test` },
    { schema: 1, profileRoot: `${logical}\\Codevalanche Desktop\\SampleApp-desktop-test` },
    { schema: 1, profileRoot: `${logical}\\creator-desktop-test\\..\\creator-desktop-test` },
    { schema: 1, profileRoot: `${logical}\\unreserved` },
  ]) assert.throws(() => resolvePlaylistBuildProfile({ env, settings: invalid }), /playlist_gate_profile_/u)
})
