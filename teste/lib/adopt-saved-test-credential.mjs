// Private setup recovery: only the explicitly named connection in the owned QA profile.
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID, createDecipheriv } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { assertPlainPath } from './report-files.mjs'

function dpapi(mode, bytes) {
  const method=mode==='protect'?'Protect':'Unprotect'
  const script=`Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $r=[Security.Cryptography.ProtectedData]::${method}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($r))`
  const exe=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  const result=spawnSync(exe,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{input:bytes.toString('base64'),windowsHide:true,encoding:'utf8',timeout:15000,maxBuffer:128*1024})
  if(result.status!==0)throw Error('private_dpapi_failed')
  return Buffer.from(result.stdout.trim(),'base64')
}
let master,clear,stage='owner'
try {
  const root=JSON.parse(await fs.readFile(new URL('../local-settings.json',import.meta.url),'utf8')).profileRoot
  if(path.basename(root)!=='creator-desktop-test')throw Error('private_scope')
  const session=JSON.parse(await fs.readFile(await assertPlainPath(path.join(root,'control/session.json')),'utf8'))
  const setup=JSON.parse(await fs.readFile(await assertPlainPath(path.join(root,'control/credential-setup-status.json')),'utf8'))
  if(session.schema!=='CODEVALANCHE_PLAYLIST_TEST_MODE_V1'||session.pid!==setup.pid||session.runId!==setup.runId||setup.step!=='ClaudeKey')throw Error('private_owner')
  stage='reference'
  const storePath=await assertPlainPath(path.join(root,'live/auth/creator-desktop-secrets.json'))
  const statePath=await assertPlainPath(path.join(root,'live/Local State'))
  const store=JSON.parse(await fs.readFile(storePath,'utf8'))
  if(!(store.version===2||store.version===1&&store.connectionStoreVersion===2))throw Error('private_store')
  const matches=Object.entries(store.connections??{}).filter(([,entry])=>entry.label==='PLAYLIST dedicated Anthropic API'&&entry.providerId==='anthropic')
  if(matches.length!==1)throw Error('private_selection')
  const [connectionId,selected]=matches[0],ref=selected?.activation?.credentialRef
  if(!/^cvconn_[a-f0-9-]{36}$/.test(connectionId))throw Error('private_connection')
  const record=store.credentialVersions?.[ref?.version]
  if(selected?.label!=='PLAYLIST dedicated Anthropic API'||selected.providerId!=='anthropic'||selected.pending
      ||selected.connectionId!==connectionId||!ref?.credentialId||!ref?.version
      ||record?.connectionId!==connectionId||record?.credentialId!==ref.credentialId)throw Error('private_reference')
  const sessionTime=(await fs.stat(path.join(root,'control/session.json'))).mtimeMs
  if(!Number.isFinite(Date.parse(record.createdAt))||Date.parse(record.createdAt)<sessionTime)throw Error('private_creation_time')
  stage='master'
  const local=JSON.parse(await fs.readFile(statePath,'utf8'))
  const wrapped=Buffer.from(local.os_crypt.encrypted_key,'base64')
  if(wrapped.subarray(0,5).toString()!=='DPAPI')throw Error('private_wrap')
  master=dpapi('unprotect',wrapped.subarray(5))
  if(master.length!==32)throw Error('private_key_size')
  stage='cipher'
  const encrypted=Buffer.from(record.encryptedBase64,'base64')
  if(encrypted.length<31||encrypted.subarray(0,3).toString()!=='v10')throw Error('private_cipher')
  const decipher=createDecipheriv('aes-256-gcm',master,encrypted.subarray(3,15))
  decipher.setAuthTag(encrypted.subarray(-16))
  clear=Buffer.concat([decipher.update(encrypted.subarray(15,-16)),decipher.final()])
  if(!/^sk-ant-[A-Za-z0-9_-]{12,}$/u.test(clear.toString('utf8')))throw Error('private_shape')
  stage='protect'
  const protectedBytes=dpapi('protect',clear)
  const again=JSON.parse(await fs.readFile(storePath,'utf8')).connections?.[connectionId]
  if(JSON.stringify(again?.activation?.credentialRef)!==JSON.stringify(ref)||again.configRevision!==selected.configRevision)throw Error('private_changed')
  const destination=await assertPlainPath(path.join(root,'control/credentials/anthropic.dpapi'))
  const temporary=destination+'.'+randomUUID()+'.tmp'
  await fs.writeFile(temporary,protectedBytes.toString('base64'),{flag:'wx',mode:0o600})
  await fs.rename(temporary,destination)
  stage='receipt'
  const ready=await assertPlainPath(path.join(root,'control/credentials/claude-key.ready.json'))
  await fs.writeFile(ready,JSON.stringify({schema:'creator-playlist-credential-ready@1',kind:'claude-key',profile:'creator-desktop-test',ready:true,dedicated:true,createdAt:new Date().toISOString()}),{mode:0o600})
  console.log('Dedicated test credential fixture protected; no clear value exported.')
}catch{
  console.error('Pregătirea criptată nu a fost confirmată; etapă: '+stage+'. Nicio valoare privată nu este afișată.')
  process.exitCode=1
}finally{
  master?.fill(0);clear?.fill(0)
}
