// One private rehearsal resource; no compilation, staging, cache mutation or deletion.
import fs from 'node:fs'
import path from 'node:path'
import { resolvePlaylistBuildProfile } from './codevalanche-playlist-build-gate.mjs'
import { CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE_PACKAGE as definition,
  verifyCodevalancheDesktopStagedNativeExePackage } from './prepare-codevalanche-engine-host-package.mjs'
import { CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_SOURCE as originalSource,
  CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME as fileName } from './codevalanche-desktop-claude-permission-bridge.mjs'

const fail = reason => { throw new Error(`playlist_bridge_override_${reason}`) }
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
function plainOwned(profile, candidate) {
  const root = path.resolve(profile).toLowerCase(), full = path.resolve(candidate)
  if (!full.toLowerCase().startsWith(root + path.sep)) fail('outside_profile')
  for (let current = full; current.toLowerCase() !== root; current = path.dirname(current)) {
    const info = fs.lstatSync(current)
    if (info.isSymbolicLink() || info.isFile() && info.nlink > 1) fail('linked_package')
  }
  const physical = fs.realpathSync.native(full)
  if (!physical.toLowerCase().startsWith(root + path.sep)) fail('outside_profile')
  return physical
}

export function applyPlaylistBridgeOverride({ resources, repoRoot, sourceCommit, rehearsal, installIdentity,
  env = process.env, profileSettings } = {}) {
  const slot = env.CODEVALANCHE_PLAYLIST_BRIDGE_PACKAGE_ID
  if (!slot) return resources
  if (env.CODEVALANCHE_PLAYLIST_BUILD !== '1' || rehearsal !== true || installIdentity !== 'rehearsal') fail('requires_private_rehearsal')
  if (!/^[a-f0-9]{40}-[a-f0-9]{32}$/u.test(slot) || slot.slice(0, 40) !== sourceCommit) fail('source_commit_mismatch')
  const profile = resolvePlaylistBuildProfile({ repoRoot, env, settings: profileSettings })
  const packageRoot = plainOwned(profile, path.join(profile, 'build', 'package-overrides', slot, definition.outputDirectoryName))
  const manifestPath = plainOwned(profile, path.join(packageRoot, definition.manifestFile))
  const metadata = fs.statSync(manifestPath)
  if (!metadata.isFile() || metadata.size > 64 * 1024) fail('manifest_invalid')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (manifest.gitSha !== sourceCommit || manifest.exeFile !== fileName) fail('manifest_identity_mismatch')
  plainOwned(profile, path.join(packageRoot, fileName))
  verifyCodevalancheDesktopStagedNativeExePackage({ packageRoot, manifestFile: definition.manifestFile, schema: definition.schema })
  if (!same(fs.realpathSync.native(path.join(repoRoot, '.playlist-build')), path.join(profile, 'build'))) fail('build_alias_mismatch')
  if (resources?.[originalSource] !== fileName || Object.values(resources).filter(value => value === fileName).length !== 1) fail('resource_map_mismatch')
  const source = `../../.playlist-build/package-overrides/${slot}/${definition.outputDirectoryName}/${fileName}`
  return { ...resources, [originalSource]: null, [source]: fileName }
}
