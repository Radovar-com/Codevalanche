import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES, planCodevalancheDesktopTauriPayload } from '../../scripts/codevalanche-desktop-tauri-payload.mjs'

// ASTRA-80 property: what the production updater ships must carry no audit
// document and not the offline chunk tool. It was first checked on the Next
// server trace of app/api/codevalanche-desktop/update/download. That route now
// lives in Rust (desktop/domains/api/src/routes.rs, see
// contracts/workspace_routes.json) and no Next server ships at all
// (tests/updates/fn8-installer-payload-profiles.test.mts), so the same property
// is checked where the product's bytes come from today: the installer payload
// map of every profile, and every file the native code compiles in.

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const srcTauri = path.join(repo, 'desktop', 'src-tauri')
const OFFLINE_CHUNK_TOOL = 'scripts/prepare-codevalanche-installer-files.mjs'
const relativeToRepo = absolute => path.relative(repo, absolute).replaceAll('\\', '/')
const forbidden = file => file === 'audit' || file.startsWith('audit/') || file === OFFLINE_CHUNK_TOOL

/** The literal paths a Rust file compiles in (include_str!, include_bytes!, include!), comments left out. */
export function compiledInPaths(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '')
  return [...code.matchAll(/\binclude(?:_str|_bytes)?!\s*\(\s*(?:concat!\s*\(\s*env!\s*\(\s*"CARGO_MANIFEST_DIR"\s*\)\s*,\s*)?"([^"]+)"/gu)].map(match => match[1])
}

function rustSources(directory, out = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'target' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) rustSources(full, out)
    else if (entry.name.endsWith('.rs')) out.push(full)
  }
  return out
}

function crateRoot(file) {
  for (let directory = path.dirname(file); directory.startsWith(repo); directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, 'Cargo.toml'))) return directory
  }
  return path.dirname(file)
}

test('the scanner sees every include form, and ignores commented ones', () => {
  assert.deepEqual(compiledInPaths([
    'const A: &str = include_str!("../../audit/x.md");',
    'const B: &[u8] = include_bytes!( "data.bin" );',
    'include!(concat!(env!("CARGO_MANIFEST_DIR"), "/generated.rs"));',
    '// include_str!("commented.md")',
    '/* include_bytes!("block.bin") */',
  ].join('\n')), ['../../audit/x.md', 'data.bin', '/generated.rs'])
})

test('no installer payload profile ships an audit document or the offline chunk tool', () => {
  let sources = 0
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES) {
    const { resources } = planCodevalancheDesktopTauriPayload(profile)
    for (const [source, destination] of Object.entries(resources)) {
      if (destination === null) continue
      sources += 1
      const file = relativeToRepo(path.resolve(srcTauri, source.replaceAll('*', 'x')))
      assert.ok(!forbidden(file), `${profile} ships ${source}`)
      assert.ok(!/(?:^|\/)audit\//u.test(destination) && !destination.endsWith(path.basename(OFFLINE_CHUNK_TOOL)), `${profile} ships into ${destination}`)
    }
  }
  assert.ok(sources > 0, 'the payload map is not empty')
})

test('no native source compiles in an audit document or the offline chunk tool', () => {
  const sources = rustSources(path.join(repo, 'desktop'))
  let included = 0
  for (const file of sources) {
    for (const literal of compiledInPaths(fs.readFileSync(file, 'utf8'))) {
      included += 1
      const target = literal.startsWith('/') ? path.join(crateRoot(file), literal) : path.resolve(path.dirname(file), literal)
      assert.ok(!forbidden(relativeToRepo(target)), `${relativeToRepo(file)} compiles in ${literal}`)
    }
  }
  assert.ok(included > 0, 'the scan found the native includes it must judge')
})

test('the update download route is the native one the payload ships', () => {
  const routes = JSON.parse(fs.readFileSync(path.join(repo, 'contracts', 'workspace_routes.json'), 'utf8')).routes
  const download = routes.find(route => route.path === '/api/codevalanche-desktop/update/download')
  assert.ok(download, 'the route table names the update download route')
  assert.match(download.rust, /^desktop\//u)
  assert.equal(fs.existsSync(path.join(repo, 'app', 'api')), false, 'no Next server route can trace the updater any more')
})
