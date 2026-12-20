import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import{randomUUID,createHash}from'node:crypto'
import{playlistInstallerSourceAlias}from'../lib/installer-source-alias.mjs'
import{collectCodevalancheDesktopNsisInstallerSources}from'../../scripts/codevalanche-desktop-nsis-installer-sources.mjs'

test('șablonul izolat păstrează aceeași amprentă prin alias, fără relaxarea regulii repo',()=>{
  const base=path.join(fs.realpathSync.native(path.join(process.env.APPDATA,'creator-desktop-test')),'contracts','nsis-alias-'+randomUUID())
  const repo=path.join(base,'checkout'),build=path.join(base,'build'),dist=path.join(build,'dist')
  fs.mkdirSync(path.join(repo,'desktop/src-tauri'),{recursive:true});fs.mkdirSync(dist,{recursive:true})
  fs.symlinkSync(fs.realpathSync.native(build),path.join(repo,'.playlist-build'),'junction')
  const template=path.join(dist,'installer.nsi'),hooks=path.join(repo,'desktop/src-tauri/hooks.nsh')
  fs.writeFileSync(template,'; fixture template\n');fs.writeFileSync(hooks,'; fixture hooks\n')
  assert.throws(()=>collectCodevalancheDesktopNsisInstallerSources({repoRoot:repo,templatePath:template,hooksPath:hooks}),/outside_repo/)
  const alias=playlistInstallerSourceAlias(repo,template,true)
  const result=collectCodevalancheDesktopNsisInstallerSources({repoRoot:repo,templatePath:alias,hooksPath:hooks})
  assert.equal(result.find(row=>row.path.endsWith('installer.nsi')).sha256,createHash('sha256').update(fs.readFileSync(template)).digest('hex'))
  assert.equal(playlistInstallerSourceAlias(repo,template,false),template)
})
