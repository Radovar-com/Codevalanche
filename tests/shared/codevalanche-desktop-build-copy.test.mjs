import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import * as staging from '../../scripts/codevalanche-desktop-tauri-unpacked-staging.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-copy-'))
  t.after(() => fs.rmSync(root, {recursive:true,force:true}))
  fs.mkdirSync(path.join(root, 'cargo/resources/sub'), {recursive:true})
  fs.writeFileSync(path.join(root, 'cargo/App.exe'), 'pre_bundle')
  fs.writeFileSync(path.join(root, 'cargo/resources/sub/file'), 'immutable')
  return root
}
test('prebundle resources share storage but bundler executable edits cannot alter snapshot', t => {
  const root = fixture(t)
  const source = path.join(root, 'cargo')
  const staged = staging.stageCodevalancheDesktopTauriUnpackedPayload({cargoOutputRoot:source,stageParent:root})
  assert.equal(fs.statSync(path.join(staged,'resources/sub/file')).ino, fs.statSync(path.join(source,'resources/sub/file')).ino)
  fs.writeFileSync(path.join(source,'App.exe'), 'post_bundle')
  assert.equal(fs.readFileSync(path.join(staged,'Codevalanche.exe'),'utf8'), 'pre_bundle')
})
test('unpacked cleanup releases only its owned child immediately and is idempotent', t => {
  const root = fixture(t)
  const staged = staging.stageCodevalancheDesktopTauriUnpackedPayload({cargoOutputRoot:path.join(root,'cargo'),stageParent:root})
  assert.equal(typeof staging.cleanupCodevalancheDesktopTauriUnpackedPayload,'function')
  assert.throws(() => staging.cleanupCodevalancheDesktopTauriUnpackedPayload(root), /not_owned/)
  staging.cleanupCodevalancheDesktopTauriUnpackedPayload(staged)
  staging.cleanupCodevalancheDesktopTauriUnpackedPayload(staged)
  assert.equal(fs.existsSync(staged),false)
  assert.equal(fs.existsSync(path.join(root,'cargo/resources/sub/file')),true)
})
test('shared Cargo output stages the named shell instead of the first satellite exe', t => {
  const root = fixture(t)
  const source = path.join(root,'cargo')
  fs.writeFileSync(path.join(source,'0-satellite.exe'),'satellite')
  const staged = staging.stageCodevalancheDesktopTauriUnpackedPayload({cargoOutputRoot:source,stageParent:root,mainExecutableName:'App.exe'})
  assert.equal(fs.readFileSync(path.join(staged,'Codevalanche.exe'),'utf8'),'pre_bundle')
})
test('the Linux package stages its shell under the bare product name', t => {
  const root = fixture(t)
  const source = path.join(root,'cargo')
  fs.writeFileSync(path.join(source,'Codevalanche'),'linux_shell')
  const staged = staging.stageCodevalancheDesktopTauriUnpackedPayload({cargoOutputRoot:source,stageParent:root,mainExecutableName:'Codevalanche',stagedExecutableName:'Codevalanche'})
  assert.equal(fs.readFileSync(path.join(staged,'Codevalanche'),'utf8'),'linux_shell')
  assert.equal(fs.existsSync(path.join(staged,'Codevalanche.exe')),false)
})
test('Codex payload snapshots retain their required single-link trust boundary', async t => {
  const root=fixture(t), source=path.join(root,'cargo')
  fs.mkdirSync(path.join(source,'resources/runtime/codex-cli/bin'),{recursive:true})
  fs.writeFileSync(path.join(source,'resources/runtime/codex-cli/bin/codex.exe'),'trusted')
  const staged=staging.stageCodevalancheDesktopTauriUnpackedPayload({cargoOutputRoot:source,stageParent:root})
  assert.equal(fs.statSync(path.join(staged,'resources/runtime/codex-cli/bin/codex.exe')).nlink,1)
})
test('dereferencing dependencies materializes nested file symlinks as regular files', {skip:process.platform==='win32'?'NERULAT: file symlink fixture requires Windows Developer Mode':false}, async t=>{
  const {linkCodevalancheBuildTree}=await import('../../scripts/codevalanche-desktop-build-copy.mjs')
  const root=fixture(t), source=path.join(root,'deps'), dest=path.join(root,'stage')
  fs.mkdirSync(source)
  fs.writeFileSync(path.join(root,'external.js'),'dependency')
  fs.symlinkSync(path.join(root,'external.js'),path.join(source,'entry.js'))
  linkCodevalancheBuildTree(source,dest,{dereference:true})
  assert.equal(fs.lstatSync(path.join(dest,'entry.js')).isSymbolicLink(),false)
  assert.equal(fs.readFileSync(path.join(dest,'entry.js'),'utf8'),'dependency')
})
