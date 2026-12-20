import assert from 'node:assert/strict'
import test from 'node:test'
import { createCodevalancheDesktopUpdateStateOwner } from '../../lib/desktop/updates/codevalancheDesktopUpdateStateOwner.ts'
import { createStateNotificationClient } from '../../lib/desktop/notifications/stateNotificationClient.ts'
import { EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE } from '../../lib/desktop/codevalancheDesktopUpdateUiContract.ts'
import { readCodevalancheDesktopUpdateState } from '../../lib/desktop/codevalancheDesktopUpdateUiContract.ts'

test('notification reads preserve update lifecycle ticks, commands, and automatic fallback', async () => {
  const module = await import(new URL('../../lib/desktop/notifications/notificationUpdateOwner.ts', import.meta.url).href).catch(() => ({}))
  assert.equal(typeof module.createNotificationUpdateOwner, 'function')
  let wire: any, sequence = 0, reads = 0, ticks = 0
  const timers = new Map<number, () => void>(); let next = 0
  const schedule = (fire: () => void) => { const id = ++next; timers.set(id, fire); return id }
  const client = createStateNotificationClient({ enabled: true, connect(handlers) { wire=handlers; return () => {} }, schedule: () => 0, cancel: () => {} })
  const owner = module.createNotificationUpdateOwner({
    factory: ({ readState }: any) => createCodevalancheDesktopUpdateStateOwner({ readState, schedule, cancel: (id: number) => timers.delete(id) }),
    client, scope: () => 'account-A:1',
    readState: async () => ({ ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, currentVersion: '1.0', latestVersion: '2.0', enabled: true, bytesDownloaded: ++reads }),
  })
  const send = (type: string, sources: string[] = []) => wire.message(JSON.stringify({ type, sources, epoch: 'native', sequence: ++sequence }))
  owner.subscribe((snapshot: any) => { if (snapshot.source === 'read') ticks++ })
  const interest = owner.observe({ intervalMs: 500 })
  send('ready'); await owner.refreshNow()
  for (let i=0;i<5;i++) { const [id, fire] = [...timers][0]; timers.delete(id); fire(); await owner.refreshNow(); await Promise.resolve() }
  assert.equal(reads, 1, 'one state read; lifecycle still runs on its old cadence')
  assert.ok(ticks >= 6)
  send('change', ['updates']); await owner.refreshNow(); assert.equal(reads, 2)
  owner.publishCommandResult({ ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, status: 'paused', currentVersion: '1.0', bytesDownloaded: 123 })
  assert.equal(owner.snapshot().state.bytesDownloaded, 123)
  await owner.refreshNow()
  assert.equal(reads, 3, 'command invalidates a previously retained GET')
  wire.error(); await owner.refreshNow(); await owner.refreshNow(); assert.equal(reads, 5)
  interest.release(); assert.equal(timers.size, 0)
})

test('a successful update state with an empty development version is cacheable while transport errors are not',async()=>{
  const {createNotificationUpdateOwner}=await import('../../lib/desktop/notifications/notificationUpdateOwner.ts')
  let wire:any,reads=0,failed=false
  const client=createStateNotificationClient({enabled:true,connect(h){wire=h;return()=>{}},schedule:()=>0,cancel:()=>{}})
  const fetcher=async()=>{reads++;return new Response(JSON.stringify({ok:!failed,state:{...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,currentVersion:failed?'1.0':''}}),{status:failed?503:200})}
  const owner=createNotificationUpdateOwner({factory:i=>createCodevalancheDesktopUpdateStateOwner({...i,schedule:()=>0,cancel:()=>{}}),client,scope:()=> 'A',readState:()=>readCodevalancheDesktopUpdateState(fetcher as typeof fetch)})
  const interest=owner.observe({intervalMs:5000});wire.message(JSON.stringify({type:'ready',sources:[],epoch:'native',sequence:1}))
  await owner.refreshNow();await owner.refreshNow();assert.equal(reads,1)
  failed=true;wire.message(JSON.stringify({type:'change',sources:['updates'],epoch:'native',sequence:2}));await owner.refreshNow();await owner.refreshNow();assert.equal(reads,3)
  interest.release()
})

test('active update transfers retain the original read cadence if the optional publisher is unavailable', async () => {
  const { createNotificationUpdateOwner } = await import('../../lib/desktop/notifications/notificationUpdateOwner.ts')
  let wire: any, reads = 0
  const client = createStateNotificationClient({enabled:true,connect(handlers){wire=handlers;return()=>{}},schedule:()=>0,cancel:()=>{}})
  const owner = createNotificationUpdateOwner({factory:input=>createCodevalancheDesktopUpdateStateOwner({...input,schedule:()=>0,cancel:()=>{}}),client,scope:()=> 'A',
    readState: async()=>({...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,currentVersion:'1.0',status:'downloading',bytesDownloaded:++reads})})
  const interest=owner.observe({intervalMs:500})
  wire.message(JSON.stringify({type:'ready',sources:[],epoch:'native',sequence:1}))
  await owner.refreshNow();await owner.refreshNow()
  assert.equal(owner.snapshot()?.state.bytesDownloaded,2)
  interest.release()
})
