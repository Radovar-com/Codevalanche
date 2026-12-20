import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { finalizePlaylistBuild, installAndRunP1, verifyInstalledP1Proof } from '../../scripts/codevalanche-playlist-build-gate.mjs'
import { resolveTestProfile } from '../lib/playlist.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function fixture() {
  const root = path.join(resolveTestProfile(process.env.APPDATA), 'control', 'contracts', `build-gate-${randomUUID()}`)
  fs.mkdirSync(root, { recursive: true })
  const installer = Buffer.from('CONTRACT FIXTURE; NOT AN EXECUTABLE'), commit = 'a'.repeat(40), identity = 'b'.repeat(64)
  const installerName = `Codevalanche-Desktop-Setup-contract-${path.basename(root)}.exe`
  const receiptPath = path.join(root, 'codevalanche-desktop-tauri-build-receipt.json')
  const receipt = { schema: 'codevalanche.desktop.tauri-build-receipt@1', commit, version: '1.2.3', releaseBindable: true, rehearsal: false,
    sourceIdentity: { git: { commit, dirty: false }, releaseBindable: true }, installer: { fileName: installerName, sizeBytes: installer.length } }
  const inventory = { schemaVersion: 2, sourceCommit: commit, buildReceipt: { identitySha256: identity },
    installer: { fileName: installerName, size: installer.length, sha256: hash(installer) },
    nativePayload: { byteClasses: { post_bundle: { sourceCommit: commit, buildReceiptIdentity: identity,
      files: [{ path: 'Codevalanche.exe', size: 5, sha256: 'c'.repeat(64) }] } } } }
  fs.writeFileSync(path.join(root, installerName), installer)
  fs.writeFileSync(receiptPath, JSON.stringify(receipt))
  fs.writeFileSync(path.join(root, 'codevalanche-desktop-package-inventory.json'), JSON.stringify(inventory))
  return { root, receiptPath, receipt, installerName, cleanup() {
    assert.ok(root.toLowerCase().startsWith(path.join(resolveTestProfile(process.env.APPDATA), 'control', 'contracts').toLowerCase() + path.sep))
    // Only plain files created by this contract; never recursive cleanup.
    for (const file of fs.readdirSync(root)) { assert.ok(fs.lstatSync(path.join(root, file)).isFile()); fs.unlinkSync(path.join(root, file)) }
    fs.rmdirSync(root)
  } }
}

test('final build receipt remains candidate/pending without an installed P1 proof', () => {
  const f = fixture()
  try {
    const result = finalizePlaylistBuild({ distDir: f.root })
    assert.equal(result.installed, false); assert.equal(result.acceptance.accepted, false)
    assert.equal(result.status, 'candidate'); assert.equal(result.acceptance.exitCode, 1)
    const receipt = JSON.parse(fs.readFileSync(f.receiptPath))
    assert.equal(receipt.playlistAcceptance.accepted, false)
    assert.equal(receipt.playlistAcceptance.complete, false)
    assert.equal(verifyInstalledP1Proof({ distDir: f.root }).accepted, false)
  } finally { f.cleanup() }
})

test('publish refuses missing proof even when an old receipt claims acceptance', () => {
  const f = fixture()
  try {
    fs.writeFileSync(f.receiptPath, JSON.stringify({ ...f.receipt, playlistAcceptance: { accepted: true, installed: true, complete: true } }))
    assert.throws(() => finalizePlaylistBuild({ distDir: f.root, publish: true }), /publication_requires_installed_P1/u)
    assert.equal(JSON.parse(fs.readFileSync(f.receiptPath)).playlistAcceptance.accepted, false)
  } finally { f.cleanup() }
})

test('installer filename reuse cannot reuse another artifact hash', () => {
  const f = fixture()
  try {
    fs.writeFileSync(path.join(f.root, f.installerName), 'changed bytes')
    assert.throws(() => finalizePlaylistBuild({ distDir: f.root }), /candidate_binding_invalid/u)
  } finally { f.cleanup() }
})

test('non-release builds are unbound candidates and never published or installed', () => {
  const f = fixture()
  try {
    fs.writeFileSync(f.receiptPath, JSON.stringify({ ...f.receipt, releaseBindable: false, rehearsal: true }))
    const result = finalizePlaylistBuild({ distDir: f.root })
    assert.equal(result.installed, false); assert.equal(result.binding, null)
    assert.equal(result.acceptance.accepted, false)
    assert.throws(() => finalizePlaylistBuild({ distDir: f.root, publish: true }), /publication_requires_installed_P1/u)
  } finally { f.cleanup() }
})

test('install wrapper rejects a source/fixture destination before any installer execution', () => {
  const f = fixture()
  try {
    assert.throws(() => installAndRunP1({ distDir: f.root, exe: path.join(f.root, 'Codevalanche.exe') }), /installed_path_invalid/u)
    assert.equal(fs.existsSync(path.join(f.root, 'codevalanche-playlist-candidate.json')), false)
  } finally { f.cleanup() }
})
