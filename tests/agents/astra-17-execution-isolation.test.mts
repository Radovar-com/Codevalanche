import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {codevalancheDesktopCodexCliDirectoryIdentity as directoryIdentity,codevalancheDesktopCodexCliFileIdentity as fileIdentity,isCodevalancheDesktopCodexCliRequestIsolationSealed as sealed,isCodevalancheDesktopCodexCliRequestIsolationSealedAtSpawn as spawnSealed,codevalancheDesktopCodexCliSamePath as samePath} from '../../lib/desktop/codevalancheDesktopCodexCliIsolationSeal.ts'

test('request seal accepts pristine real directories and detects extra files, changed bytes and symlinks',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'astra17-seal-'))
 try {
  const seal:any={root:{path:root,identity:directoryIdentity(await fs.lstat(root,{bigint:true}))}}
  for(const [key,name] of Object.entries({appData:'app-data',codexHome:'codex-home',localAppData:'local-app-data',osHome:'os-home',temp:'temp',workspace:'workspace'})){
   const p=path.join(root,name); await fs.mkdir(p); seal[key]={path:p,identity:directoryIdentity(await fs.lstat(p,{bigint:true}))}
  }
  async function file(name:string,bytes:string){const filePath=path.join(seal.codexHome.path,name);await fs.writeFile(filePath,bytes);return {filePath,identity:fileIdentity(await fs.lstat(filePath,{bigint:true})),sha256:createHash('sha256').update(bytes).digest('hex')}}
  const auth=await file('auth.json','{}'), config=await file('environments.toml','')
  async function check(expected:boolean){assert.equal(await sealed(seal,auth,config,process.platform),expected);assert.equal(spawnSealed(seal,auth,config,process.platform),expected)}
  await check(true)
  const extra=path.join(seal.temp.path,'unexpected');await fs.writeFile(extra,'x');await check(false);await fs.unlink(extra);await check(true)
  await fs.writeFile(auth.filePath,'changed');await check(false)
  await fs.unlink(auth.filePath);await fs.symlink(config.filePath,auth.filePath);await check(false)
 } finally {await fs.rm(root,{recursive:true,force:true})}
})
test('path comparison applies Windows case folding only on Windows',()=>{
 assert.equal(samePath('/tmp/ABC','/tmp/abc','win32'),true)
 assert.equal(samePath('/tmp/ABC','/tmp/abc','linux'),false)
 assert.equal(samePath('/tmp/a/../b','/tmp/b','linux'),true)
})
