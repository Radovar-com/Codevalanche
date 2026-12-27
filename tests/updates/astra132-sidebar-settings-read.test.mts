import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import {createStateNotificationClient} from '../../lib/desktop/notifications/stateNotificationClient.ts'
import {readNotificationSettings} from '../../lib/desktop/notifications/notificationStateRead.ts'
import {sendCodevalancheDesktopUpdateCommand} from '../../lib/desktop/codevalancheDesktopUpdateUiContract.ts'
import {normalizeCodevalancheDesktopUpdateSettings} from '../../lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts'

function sidebarReadCallback(name='readSettings') {
  const source=ts.createSourceFile('sidebar.tsx',readFileSync(new URL('../../app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
  let callback:ts.Expression|undefined
  const visit=(node:ts.Node)=>{
    if(ts.isCallExpression(node)&&node.expression.getText(source)==='createCodevalancheDesktopAppUpdateLifecycle'){
      const object=node.arguments[0];if(object&&ts.isObjectLiteralExpression(object))for(const property of object.properties)if(ts.isPropertyAssignment(property)&&property.name.getText(source)===name)callback=property.initializer
    }
    ts.forEachChild(node,visit)
  };visit(source);assert.ok(callback)
  return ts.transpileModule('exports.read='+callback.getText(source),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
}

test('the actual sidebar lifecycle callback retains a confirmed missing settings observation',async()=>{
  let wire:any,reads=0
  const client=createStateNotificationClient({enabled:true,connect(h){wire=h;return()=>{}},schedule:()=>0,cancel:()=>{}})
  client.subscribe('settings',()=>{});wire.message(JSON.stringify({type:'ready',sources:[],epoch:'native',sequence:1}))
  const load=async()=>{reads++;return {ok:false,loadState:'missing_file',error:'settings_file_missing',settings:{updates:{automaticDownload:false}}}}
  const installs:boolean[]=[]
  const code=sidebarReadCallback()
  const exported:{read?:()=>Promise<unknown>}={}
  new Function('exports','fetchCodevalancheDesktopSettings','normalizeCodevalancheDesktopUpdateSettings','setInstallsOnQuit','readNotificationSettings',code)(exported,load,normalizeCodevalancheDesktopUpdateSettings,(value:boolean)=>installs.push(value),(read:typeof load)=>readNotificationSettings(read,{client,scope:()=> 'A'}))
  assert.deepEqual(await exported.read!(),{ok:false,automaticDownload:true})
  assert.deepEqual(await exported.read!(),{ok:false,automaticDownload:true})
  assert.equal(reads,1,'the sidebar is also a settings reader; CLI caching alone is insufficient')
  assert.deepEqual(installs,[false,false])
})

test('the actual sidebar callback keeps successful consent checks fresh before a native invalidation arrives',async()=>{
  let wire:any, reads=0, consent=true
  const client=createStateNotificationClient({enabled:true,connect(h){wire=h;return()=>{}},schedule:()=>0,cancel:()=>{}})
  client.subscribe('settings',()=>{});wire.message(JSON.stringify({type:'ready',sources:[],epoch:'native',sequence:1}))
  const load=async()=>{reads++;return {ok:true,settings:{updates:{automaticDownload:consent,automaticDownloadMigration:'default-on-2026-10-10'}}}}
  const installs:boolean[]=[]
  const exported:{read?:()=>Promise<unknown>}={}
  new Function('exports','fetchCodevalancheDesktopSettings','normalizeCodevalancheDesktopUpdateSettings','setInstallsOnQuit','readNotificationSettings',sidebarReadCallback())(exported,load,normalizeCodevalancheDesktopUpdateSettings,(value:boolean)=>installs.push(value),(read:typeof load)=>readNotificationSettings(read,{client,scope:()=> 'A'}))
  assert.deepEqual(await exported.read!(),{ok:true,automaticDownload:true})
  consent=false
  assert.deepEqual(await exported.read!(),{ok:true,automaticDownload:false})
  assert.equal(reads,2)
  assert.deepEqual(installs,[true,false])
})

test('the native settings-change callback refreshes the existing owner after invalidating consent',async()=>{
  const source=ts.createSourceFile('sidebar.tsx',readFileSync(new URL('../../app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
  let callback:ts.Expression|undefined
  const visit=(node:ts.Node)=>{if(ts.isVariableDeclaration(node)&&node.name.getText(source)==='announceSettingsObservation')callback=node.initializer;ts.forEachChild(node,visit)}
  visit(source);assert.ok(callback)
  const code=ts.transpileModule('exports.changed='+callback.getText(source),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  const order:string[]=[],exported:{changed?:()=>void}={}
  new Function('exports','window','owner',code)(exported,{dispatchEvent(event:Event){assert.equal(event.type,'codevalanche-desktop-settings-changed');order.push('consent-invalidated')}},{refreshNow(){order.push('fresh-owner-observation');return Promise.resolve()}})
  exported.changed!()
  assert.deepEqual(order,['consent-invalidated','fresh-owner-observation'],'a change just after the old tick must not wait another full tick after native detection')
})

test('the sidebar lifecycle tells the update engine that nobody pressed its download, and a click does not',async()=>{
  const sent:unknown[]=[],exported:{read?:(action:string)=>Promise<unknown>}={}
  const answer=async(_url:unknown,init?:RequestInit)=>{sent.push(JSON.parse(String(init?.body)));return new Response('{"ok":true,"state":{}}')}
  const send:typeof sendCodevalancheDesktopUpdateCommand=(action,_fetch,automatic)=>sendCodevalancheDesktopUpdateCommand(action,answer as typeof fetch,automatic)
  new Function('exports','sendCodevalancheDesktopUpdateCommand',sidebarReadCallback('sendCommand'))(exported,send)
  await exported.read!('download')
  await sendCodevalancheDesktopUpdateCommand('download',answer as typeof fetch)
  assert.deepEqual(sent,[{action:'download',automatic:true},{action:'download'}])
})
