import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import {createStateNotificationClient} from '../../lib/desktop/notifications/stateNotificationClient.ts'
import {observeCodevalancheStudioAutomationList} from '../../app/studio/_components/codevalancheStudioAutomationsData.ts'

const scopeOf=(id:string)=>({key:id,workspaceId:id,rootDir:'/'+id})
function actualListRead(client:ReturnType<typeof createStateNotificationClient>, load:()=>Promise<unknown>) {
  const source=ts.createSourceFile('dialog.tsx',readFileSync(new URL('../../app/studio/_components/CodevalancheStudioAutomationsDialog.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
  let callback:ts.Expression|undefined
  const visit=(node:ts.Node)=>{
    if(ts.isVariableDeclaration(node)&&node.name.getText(source)==='refreshList'&&node.initializer&&ts.isCallExpression(node.initializer))callback=node.initializer.arguments[0]
    ts.forEachChild(node,visit)
  };visit(source);assert.ok(callback)
  const code=ts.transpileModule('exports.read='+callback.getText(source),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  const output:{read?:(scope:unknown)=>Promise<unknown>}={},view:any={}
  const bindings = {
    exports: output,
    fetchCodevalancheStudioAutomations: load,
    listReads: { current: new Map() },
    failedLists: { current: new Set() },
    viewRef: { current: ['fixture','second'].map(id => scopeOf(id)) },
    setNowMs: () => {},
    UNREAD: { items: [], health: null, read: { phase: 'loading' } },
    setLists: (next: (lists: Map<string, unknown>) => Map<string, unknown>) => { view.lists = next(view.lists ?? new Map()) },
    getStateNotificationClient: () => client,
  }
  new Function(...Object.keys(bindings), code)(...Object.values(bindings))
  return {read:output.read!,view}
}

test('the actual automation dialog reader restores fallback after failure and parks it after recovery',async()=>{
  let wire:any,succeeds=false
  const client=createStateNotificationClient({enabled:true,connect(h){wire=h;return()=>{}},schedule:()=>0,cancel:()=>{}})
  const availability:boolean[]=[]
  client.subscribe('automation-health',()=>{},ready=>availability.push(ready))
  wire.message(JSON.stringify({type:'ready',sources:[],epoch:'native',sequence:1}))
  const reader=actualListRead(client,async()=>succeeds?{ok:true,items:[{id:'unchanged-business-item'}],health:{schedulerAlive:true}}:{ok:false,error:'observation_failed'})
  await reader.read(scopeOf('fixture'))
  assert.deepEqual(availability,[false,true,false])
  assert.deepEqual(reader.view.lists.get('fixture').read,{phase:'failed',error:'observation_failed'})
  succeeds=true;await reader.read(scopeOf('second'))
  assert.deepEqual(availability,[false,true,false],'a second project that answers does not vouch for the first')
  await reader.read(scopeOf('fixture'))
  assert.deepEqual(availability,[false,true,false,true])
  assert.deepEqual(reader.view.lists.get('fixture'),{items:[{id:'unchanged-business-item'}],health:{schedulerAlive:true},read:{phase:'ready'}})
})

test('a stale dialog read cannot revoke observation coverage for the current project',async()=>{
  let wire:any
  const client=createStateNotificationClient({enabled:true,connect(h){wire=h;return()=>{}},schedule:()=>0,cancel:()=>{}})
  client.subscribe('automation-health',()=>{})
  wire.message(JSON.stringify({type:'ready',sources:[],epoch:'native',sequence:1}))
  const reader=actualListRead(client,async()=>({ok:false,error:'old-project'}))
  await reader.read(scopeOf('old-project'))
  assert.equal(client.healthy('automation-health'),true)
  assert.deepEqual(reader.view,{})
})

test('the automation list coalesces native changes and parks the retry while hidden', async () => {
  let count = 0
  let wire!: { message(data: string): void }
  const client = createStateNotificationClient({
    enabled: true,
    connect(handlers) { wire = handlers; return () => {} },
    schedule: () => 0,
    cancel: () => {},
  })
  type Handle = ReturnType<typeof setTimeout>
  const timers = new Map<Handle, () => void>()
  let timerId = 0
  const timer = {
    setTimeout(callback: () => void) {
      const id = ++timerId as unknown as Handle
      timers.set(id, callback)
      return id
    },
    clearTimeout(id: Handle) { timers.delete(id) },
  }
  const visibilityListeners = new Set<() => void>()
  const visibility = {
    visibilityState: 'visible',
    addEventListener(_: string, listener: () => void) { visibilityListeners.add(listener) },
    removeEventListener(_: string, listener: () => void) { visibilityListeners.delete(listener) },
  }
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  const stop = observeCodevalancheStudioAutomationList(async () => { count++ }, () => 5_000, {
    notifications: client, timer, visibility,
  })
  await settle()
  assert.equal(count, 1)
  assert.equal(timers.size, 1)
  wire.message(JSON.stringify({ type: 'ready', sources: [], epoch: 'native', sequence: 1 }))
  await settle()
  assert.equal(count, 2, 'both native sources share the reconciliation')
  assert.equal(timers.size, 0, 'the healthy stream needs no periodic read')
  wire.message(JSON.stringify({ type: 'change', sources: ['automations', 'automation-health'], epoch: 'native', sequence: 2 }))
  await settle()
  assert.equal(count, 3)
  client.reportRead('automation-health', false)
  assert.equal(timers.size, 1)
  visibility.visibilityState = 'hidden'
  for (const listener of visibilityListeners) listener()
  assert.equal(timers.size, 0)
  wire.message(JSON.stringify({ type: 'change', sources: ['automations'], epoch: 'native', sequence: 3 }))
  await settle()
  assert.equal(count, 3, 'a hidden view does not read on native changes')
  visibility.visibilityState = 'visible'
  for (const listener of visibilityListeners) listener()
  await settle()
  assert.equal(count, 4)
  assert.equal(timers.size, 1)
  stop()
  assert.equal(timers.size, 0)
  assert.equal(visibilityListeners.size, 0)
})
