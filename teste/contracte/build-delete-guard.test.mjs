import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createBuildDeletionGuard } from '../lib/build-delete-guard.mjs'

test('buildul poate curăța numai datele proprii și păstrează junctionul din checkout', () => {
  const fixture=path.join(process.env.APPDATA,'creator-desktop-test','contracts','deletions-'+randomUUID())
  const owned=path.join(fixture,'owned');fs.mkdirSync(owned,{recursive:true})
  const guard=createBuildDeletionGuard(owned)
  const outside=path.join(fixture,'preserved.txt');fs.writeFileSync(outside,'preserved')
  assert.throws(()=>guard.rmSync(outside,{force:true}),/profilului/)
  assert.equal(fs.readFileSync(outside,'utf8'),'preserved')
  const cache=path.join(owned,'cache');fs.mkdirSync(cache);fs.writeFileSync(path.join(cache,'old'),'temporary')
  const junction=path.join(fixture,'build-cache-link')
  const created=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','New-Item -ItemType Junction -Path $env:PLAYLIST_GUARD_LINK -Target $env:PLAYLIST_GUARD_TARGET | Out-Null'],{
    windowsHide:true,env:{...process.env,PLAYLIST_GUARD_LINK:junction,PLAYLIST_GUARD_TARGET:fs.realpathSync.native(cache)},encoding:'utf8',
  })
  assert.equal(created.status,0,'native junction fixture creation')
  guard.rmSync(junction,{recursive:true,force:true})
  assert.ok(fs.lstatSync(junction).isSymbolicLink())
  assert.deepEqual(fs.readdirSync(cache),[])
  assert.throws(()=>guard.rmSync(owned,{recursive:true,force:true}),/profilului/)
})
