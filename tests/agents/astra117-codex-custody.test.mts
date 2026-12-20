import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import test from 'node:test'
import {CodevalancheDesktopCodexCliAppServerSession} from '../../lib/desktop/codevalancheDesktopCodexCliAppServerProcess.ts'

function fixture(proven:boolean,platform:NodeJS.Platform) {
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),pid:42,
    kill:()=>true,stopOwned:async()=>true,waitOwnedClosed:async()=>proven})
  const session=new CodevalancheDesktopCodexCliAppServerSession({child,executablePath:process.execPath,args:[],cwd:process.cwd(),env:{},
    platform,purpose:'metadata',installApplyPatchShim:false,onNotification:()=>{}})
  return {child,session}
}

for(const platform of ['linux','win32'] as const) {
  test(`Codex ${platform} raw close does not imply a confirmed owned tree`,async()=>{
    const {child,session}=fixture(false,platform)
    child.emit('close',0,null)
    assert.equal(session.readClosureConfirmed(),false)
    await assert.rejects(session.dispose())
    assert.equal(session.readClosureConfirmed(),false)
  })
  test(`Codex ${platform} disposal accepts explicit owned-tree closure`,async()=>{
    const {child,session}=fixture(true,platform)
    child.emit('close',0,null)
    await session.dispose()
    assert.equal(session.readClosureConfirmed(),true)
  })
}
