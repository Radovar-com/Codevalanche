import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { resolvePlaylistBuildProfile } from './codevalanche-playlist-build-gate.mjs'
import { MISSION_CLI_CAPABILITY } from '../teste/lib/installed-guard.mjs'

const name = 'codevalanche-playlist-mission-cli.exe'
const schema = 'playlist.mission-cli-package.v1'
const fail = reason => { throw new Error('playlist_mission_cli_' + reason) }
const normalized = value => path.resolve(value).toLowerCase()
const overridePrefix = '../../.playlist-build/package-overrides/'

// NSIS opens the literal resource path. Resolving the two parent segments
// avoids its Win32 path length limit in the isolated QA worktree.
export function normalizeQaPackageSources(resources, tauriDirectory) {
  return Object.fromEntries(Object.entries(resources).map(([source, destination]) => [
    source.startsWith(overridePrefix) ? path.resolve(tauriDirectory, source) : source, destination,
  ]))
}

function ownedFile(profile, file, limit) {
  for (let current = file; normalized(current) !== normalized(profile); current = path.dirname(current)) {
    if (!normalized(current).startsWith(normalized(profile) + path.sep)) fail('outside_profile')
    const metadata = fs.lstatSync(current)
    if (metadata.isSymbolicLink() || (metadata.isFile() && metadata.nlink > 1)) fail('linked_input')
  }
  const real = fs.realpathSync.native(file)
  if (!normalized(real).startsWith(normalized(profile) + path.sep)) fail('outside_profile')
  const metadata = fs.statSync(real)
  if (!metadata.isFile() || metadata.size === 0 || metadata.size > limit) fail('invalid_input')
  return fs.readFileSync(real)
}

export function playlistMissionCliPackage({ repoRoot, sourceCommit, rehearsal, installIdentity,
  env = process.env, profileSettings } = {}) {
  const slot = env.CODEVALANCHE_PLAYLIST_MISSION_PACKAGE_ID
  if (!slot) return null
  if (env.CODEVALANCHE_PLAYLIST_BUILD !== '1' || rehearsal !== true || installIdentity !== 'rehearsal') {
    fail('requires_private_rehearsal')
  }
  if (!/^[a-f0-9]{40}-[a-f0-9]{32}$/u.test(slot) || slot.slice(0, 40) !== sourceCommit) fail('source_mismatch')
  const profile = resolvePlaylistBuildProfile({ repoRoot, env, settings: profileSettings })
  const build = path.join(profile, 'build')
  if (normalized(fs.realpathSync.native(path.join(repoRoot, '.playlist-build'))) !== normalized(build)) fail('build_alias_mismatch')
  const directory = path.join(build, 'package-overrides', slot, 'missions-cli')
  const manifest = JSON.parse(ownedFile(profile, path.join(directory, 'manifest.json'), 16 * 1024))
  if (Object.keys(manifest ?? {}).sort().join('|') !== 'schema|sha256|sourceCommit'
      || manifest.schema !== schema || manifest.sourceCommit !== sourceCommit || !/^[a-f0-9]{64}$/u.test(manifest.sha256)) {
    fail('manifest_mismatch')
  }
  const bytes = ownedFile(profile, path.join(directory, name), 32 * 1024 * 1024)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (bytes.toString('ascii', 0, 2) !== 'MZ' || !bytes.includes(Buffer.from(MISSION_CLI_CAPABILITY)) || sha256 !== manifest.sha256) {
    fail('image_mismatch')
  }
  return { sha256, source: overridePrefix + slot + '/missions-cli/' + name,
    destination: 'resources/' + name }
}
