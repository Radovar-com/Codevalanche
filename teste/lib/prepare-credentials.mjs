import fs from 'node:fs/promises'
import path from 'node:path'
import { InstalledApp } from './installed-app.ts'
import { assertPlainPath } from './report-files.mjs'
import { signInDedicatedAccount, openClaudeKeyForm, sealClaudeKeyFromField, saveClaudeKeyForm, markAccountReady, markClaudeKeyReady } from '../specs/areas/credentials.ts'

const step=process.argv[2]
if(!['Account','ClaudeKey'].includes(step))throw Error('Pas de pregătire invalid.')
const root=process.env.PLAYLIST_PROFILE_ROOT
if(!root||path.basename(root)!=='creator-desktop-test')throw Error('Profilul dedicat lipsește.')
const statusFile=await assertPlainPath(path.join(root,'control','credential-setup-status.json'))
let app
async function status(phase){
  const value={schema:'playlist.credential-setup.v1',step,phase,pid:app?.pid??null,runId:process.env.PLAYLIST_RUN_ID,time:new Date().toISOString()}
  await fs.writeFile(statusFile,JSON.stringify(value))
  console.log(JSON.stringify({step,phase}))
}
try{
  await status('starting')
  app=await InstalledApp.launch()
  let settled=false,failed=false
  const signing=signInDedicatedAccount(app).then(()=>{settled=true},()=>{failed=true;settled=true})
  let announced=false
  while(!settled){
    try{
      const request=JSON.parse(await fs.readFile(path.join(root,'control','auth-request.json'),'utf8'))
      if(!announced&&request.pid===app.pid&&request.runId===app.runId&&request.createdAtEpochMs>=app.startedAt){
        await status('waiting-account');announced=true
      }
    }catch{/* Private URL transport is never copied into status or output. */}
    await new Promise(resolve=>setTimeout(resolve,250))
  }
  await signing
  if(failed)throw Error('Private account setup was not confirmed.')
  await markAccountReady(app)
  if(step==='ClaudeKey'){
    await app.withPrivateInput(async()=>{
      await openClaudeKeyForm(app)
      await status('waiting-key-tab')
      await sealClaudeKeyFromField(app)
      await saveClaudeKeyForm(app)
    })
    await markClaudeKeyReady(app)
  }
  await app.stop()
  await status('ready')
}catch{
  try{await app?.stop()}catch{}
  await status('failed')
  console.error('Pregătirea privată nu a fost confirmată; datele introduse nu sunt afișate în raport.')
  process.exitCode=1
}
