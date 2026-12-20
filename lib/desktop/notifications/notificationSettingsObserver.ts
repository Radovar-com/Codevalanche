import {getStateNotificationClient} from './stateNotificationClient.ts'
import {notificationSessionScope, readNotificationSettings} from './notificationStateRead.ts'

type SettingsObservation = {ok:boolean; settings?:unknown; revision?:string|null; loadState?:string|null; error?:string|null}

/** Transport resync is not itself a preference change or a new update consent. */
export function observeNotificationSettings<T extends SettingsObservation>(changed:()=>void, input:{
  load:()=>Promise<T>
  client?:ReturnType<typeof getStateNotificationClient>
  scope?:()=>string|null
  schedule?:(fire:()=>void,ms:number)=>unknown
  cancel?:(timer:unknown)=>void
}) {
  const client=input.client??getStateNotificationClient()
  if(!client.enabled)return()=>{}
  const scope=input.scope??notificationSessionScope
  const schedule=input.schedule??((fire,ms)=>setTimeout(fire,ms))
  const cancel=input.cancel??(timer=>clearTimeout(timer as ReturnType<typeof setTimeout>))
  let active=true,reading=false,queued=false,queuedSilent=false,announcing=false,wasHealthy=false,timer:unknown=null
  let previous:{scope:string;document:string}|null=null
  const arm=()=>{if(active&&timer===null)timer=schedule(()=>{timer=null;void refresh()},5000)}
  const refresh=async(silent=false)=>{
    if(!active)return
    if(reading){queued=true;queuedSilent ||= silent;return}
    reading=true
    const identity=scope()
    try {
      const result=await readNotificationSettings(input.load,{client,scope})
      if(!active||identity===null||identity!==scope())return
      const confirmed=result.ok||(result.loadState==='missing_file'&&result.error==='settings_file_missing')
      client.reportRead('settings',confirmed)
      if(!confirmed){arm();return}
      const document=JSON.stringify([result.revision??null,result.loadState??null,result.settings??null])
      const differs=previous?.scope===identity&&previous.document!==document
      previous={scope:identity,document}
      if(differs&&!silent){announcing=true;try{changed()}finally{announcing=false}}
    } catch {if(active){client.reportRead('settings',false);arm()}}
    finally {
      reading=false
      if(active&&!client.healthy('settings'))arm()
      if(queued){const silentNext=queuedSilent;queued=false;queuedSilent=false;void refresh(silentNext)}
    }
  }
  const release=client.subscribe('settings',()=>{void refresh()},healthy=>{
    if(healthy&&timer!==null){cancel(timer);timer=null}
    if(!healthy&&wasHealthy)arm()
    wasHealthy=healthy
  })
  // A successful local save already emitted the original business event.
  // Remember its document without synthesizing the same event again from disk.
  const localChanged=()=>{if(!announcing)void refresh(true)}
  if(typeof window!=='undefined')window.addEventListener('codevalanche-desktop-settings-changed',localChanged)
  return()=>{active=false;release();if(timer!==null)cancel(timer);if(typeof window!=='undefined')window.removeEventListener('codevalanche-desktop-settings-changed',localChanged)}
}
