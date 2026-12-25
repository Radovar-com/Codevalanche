import '../_helpers/codevalancheTestSandboxIsolate.mts'
import './fn3a-permission-catalog.test.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createServer } from 'node:http'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gradeObservation, prepareRustSatellite, satelliteSpawnEnvironment, startSatelliteProcess } from "../helpers/rustSatelliteHarness.mts"
import { prepareCodevalancheDesktopClaudePermissionBridge, __resetCodevalancheDesktopClaudePermissionBridgeHostForTests as reset } from '../../lib/desktop/codevalancheDesktopClaudePermissionBridge.ts'
import { catalog, projectHost } from './fn3a-permission-tools.mts'
const satellite = "claude-permission-bridge"
const binary = prepareRustSatellite(satellite).then(result => result["codevalanche-claude-permission-bridge"])


test("the native permission bridge identifies itself and advertises MCP tool capability", async () => {
  const bridge = startSatelliteProcess(await binary, [], { stdin: "pipe" })
  bridge.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n")
  bridge.closeStdin()
  const response = await bridge.observeStdoutJsonLine("MCP initialize", 10_000)
  assert.equal(await bridge.waitForExit("MCP shutdown", 10_000), 0, bridge.log())
  assert.deepEqual(gradeObservation(satellite, "initialize", response, "native MCP identity"), {
    id: 1,
    protocolVersion: "2025-06-18",
    serverInfo: { name: "codevalanche-permission", version: "1.0.0" },
  })
})

const flags=Object.fromEntries(['COMPUTER_USE','BROWSER_TOOLS','PEER_TOOLS','PREVIEW_TOOLS','WAKE_TOOLS','MONITOR_TOOLS','BROWSER_SCREENSHOT','VERCEL_PUBLISH','SUPABASE'].map(x=>[`CODEVALANCHE_${x}_ENABLED`,'1']))
function rpc(command: string, args: string[], env: Record<string, string>) {
  const child = spawn(command, args, {
    env: {...satelliteSpawnEnvironment(), ...env},
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const waiting = new Map<string, (value: any) => void>()
  const backlog: any[] = []
  const closed = new Promise<number | null>(resolve => child.once('close', resolve))
  createInterface({input: child.stdout}).on('line', line => {
    const value = JSON.parse(line)
    const key = String(value.id)
    const done = waiting.get(key)
    if (!done) backlog.push(value)
    else {
      waiting.delete(key)
      done(value)
    }
  })
  return {
    send(value: unknown) {
      child.stdin.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\n')
    },
    async answer(id: string | number) {
      const prior = backlog.findIndex(x => x.id === id)
      if (prior >= 0) return backlog.splice(prior, 1)[0]
      return new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('MCP timeout id=' + id + ': ' + stderr)), 10_000)
        waiting.set(String(id), value => { clearTimeout(timer); resolve(value) })
      })
    },
    async stop() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 1_000)
      try {
        assert.equal(await closed, 0, 'MCP server did not shut down cleanly: ' + stderr)
        assert.deepEqual(backlog, [], 'unsolicited or duplicate MCP responses')
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
const message=(id:any,method:string,params?:any)=>({jsonrpc:'2.0',id,method,...(params?{params}:{})})
function normalized(body:any){const copy=structuredClone(body);if(copy?.callNonce){assert.match(copy.callNonce,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);copy.callNonce='<nonce>'}return copy}

test('Rust stdio matches the actual TS-generated MCP server across lists, dispatch, failures, guide and cancellation',{timeout:60000},async(t)=>{
 const built = await binary
 const root=await mkdtemp(path.join(os.tmpdir(),'fn3a-permission-differential-'));const old=process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR;process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=root
 const calls: string[] = []
 const plan = await prepareCodevalancheDesktopClaudePermissionBridge({
   runId: 'differential', workspaceRoot: root, emit: {} as never,
   peerHost: { projects: projectHost, async request() { throw new Error('test peer port') } },
   previewHost: { async request({tool}) { calls.push(tool); throw new Error('test preview port') } },
   omitIosPreview: true,
 })
 const hostEnv = plan.mcpServer!.env
 const script=plan.mcpServer!.args[0]!
 const requests:any[]=[];const pending=new Map<string,any>();let mode='echo'
 const server=createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{assert.equal(req.headers.authorization,'Bearer fixture-token');const value=JSON.parse(body);requests.push(value);res.setHeader('content-type','application/json');if(mode==='malformed'){res.end('invalid json');return}if(value.kind==='computer_use_cancel'){const waiting=pending.get(value.callNonce);waiting?.end(JSON.stringify({isError:true,content:[{type:'text',text:'interrupted'}]}));res.end('{"ok":true}');return}if(mode==='wait'){pending.set(value.callNonce,res);return}if(mode==='refused'){res.statusCode=500;res.end('{"message":"refused"}');return}res.end(JSON.stringify({content:[{type:'text',text:'approved'}],structuredContent:normalized(value)}))})})
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const port=(server.address() as any).port
 const transport={CODEVALANCHE_PERMISSION_URL:`http://127.0.0.1:${port}/permission`,CODEVALANCHE_PERMISSION_TOKEN:'fixture-token'}
 // Run the two transports in succession. Keep the entire wire transcript so
 // a missing, duplicated or reordered permission request fails the comparison.
 async function exercise(command: string, args: string[], env: Record<string, string>) {
   const session = rpc(command, args, env)
   const replies: unknown[] = []
   requests.length = 0
   pending.clear()
   mode = 'echo'
   async function exchange(value: ReturnType<typeof message>) {
     session.send(value)
     replies.push(await session.answer(value.id))
   }
   try {
     await exchange(message(1, 'initialize'))
     await exchange(message(2, 'tools/list'))
     for (const name of ['ios_preview', 'codevalanche_step_done', 'android_device', 'missions_start_agents', 'codevalanche_list_automations']) {
       const allowed = name === 'codevalanche_step_done' && env.CODEVALANCHE_PEER_TOOLS_ENABLED === '1'
       const before = requests.length
       await exchange(message('cap-' + name, 'tools/call', {name, arguments:{step:1, done:false}}))
       if (allowed) {
         assert.equal(requests.length, before + 1)
         assert.equal(requests[before].kind, 'peer')
         assert.equal(requests[before].tool, name)
         assert.deepEqual(requests[before].arguments, {step:1, done:false})
       } else {
         assert.deepEqual((replies.at(-1) as { error: unknown }).error, {code:-32602, message:'Unknown Codevalanche MCP tool'})
         assert.equal(requests.length, before, 'unoffered tool reached the host: ' + name)
       }
     }
     await exchange(message(3, 'absent'))
     await exchange(message('unknown', 'tools/call', {name:'absent'}))
     session.send('{broken')
     session.send({method:'notifications/initialized'})
     if (env.CODEVALANCHE_COMPUTER_USE_ENABLED === '1') {
       for (const tools of [catalog.computer, catalog.browser, catalog.peer, catalog.preview, catalog.wake, catalog.supabase]) {
         const name = tools[0].name
         await exchange(message('call-' + name, 'tools/call', {name, arguments:{sample:true}}))
       }
       mode = 'refused'
       await exchange(message('refused', 'tools/call', {name:catalog.peer[0].name}))
       mode = 'echo'
       if (env.CODEVALANCHE_PROGRESSIVE_TOOLS === '1') {
         for (const name of [catalog.computer[0].name, 'codevalanche_step_done', 'ios_preview', ' absent ']) {
           await exchange(message(name, 'tools/call', {name:'read_tool_guide', arguments:{name}}))
         }
       }
       mode = 'wait'
       const id = 'cancel'
       session.send(message(id, 'tools/call', {name:catalog.computer[0].name, arguments:{}}))
       const deadline = performance.now() + 10_000
       while (!requests.some(x => x.callId === id)) {
         assert.ok(performance.now() < deadline, 'missing permission request before cancellation')
         await new Promise(resolve => setTimeout(resolve, 10))
       }
       session.send({method:'notifications/cancelled', params:{requestId:id}})
       const cancelled = await session.answer(id)
       assert.deepEqual(cancelled.result, {isError:true, content:[{type:'text', text:'interrupted'}]})
       replies.push(cancelled)
     }
   } finally {
     await session.stop()
   }

   return {replies, requests:requests.map(normalized)}
 }
 try {
   await t.test('a forged preview post cannot reach the restricted host', async () => {
     const response = await fetch(hostEnv.CODEVALANCHE_PERMISSION_URL, {
       method: 'POST', headers: {authorization: 'Bearer ' + hostEnv.CODEVALANCHE_PERMISSION_TOKEN},
       body: JSON.stringify({kind:'preview', tool:'ios_preview', arguments:{}}),
     })
     assert.equal(response.status, 500)
     assert.deepEqual(await response.json(), {message:'claude_permission_bridge_tool_unknown'})
     assert.deepEqual(calls, [])
   })
   await t.test('ordinary TS preview still lists iOS without any project offer', async () => {
     const web = await prepareCodevalancheDesktopClaudePermissionBridge({
       runId:'web', workspaceRoot:root, emit:{} as never,
       previewHost:{async request() { throw new Error('test web port') }},
     })
     try {
       assert.equal(web.mcpServer!.env.CODEVALANCHE_OMIT_IOS_PREVIEW, undefined)
       assert.equal(web.preAllowedToolNames, undefined)
       const child = rpc(process.execPath, [web.mcpServer!.args[0]!], {...web.mcpServer!.env})
       try {
         child.send(message(1, 'tools/list'))
         const list = await child.answer(1)
         assert.deepEqual(list.result.tools.map((tool:{name:string}) => tool.name),
           ['preview_start', 'preview_status', 'preview_stop', 'ios_preview'])
       } finally { await child.stop() }
     } finally { await web.cleanup() }
   })
   const variants = {
     peerOnly: {CODEVALANCHE_PEER_TOOLS_ENABLED:'1'},
     previewOnly: {CODEVALANCHE_PREVIEW_TOOLS_ENABLED:'1'},
     disabled: {},
     enabled: flags,
     progressive: {...flags, CODEVALANCHE_PROGRESSIVE_TOOLS:'1'},
     restricted: {...flags, CODEVALANCHE_BROWSER_SCREENSHOT_ENABLED:'0', CODEVALANCHE_VERCEL_PUBLISH_ENABLED:'0', CODEVALANCHE_MONITOR_TOOLS_ENABLED:'0'},
   }
   for (const [label, variant] of Object.entries(variants)) {
     await t.test(label, async () => {
       const env = {...Object.fromEntries(Object.keys(flags).map(k=>[k,'0'])), ...variant, ...transport}
       const expected = await exercise(process.execPath, [script], {
         ...env,
         CODEVALANCHE_PEER_TOOL_OFFER_PATH: hostEnv.CODEVALANCHE_PEER_TOOL_OFFER_PATH,
         CODEVALANCHE_OMIT_IOS_PREVIEW: hostEnv.CODEVALANCHE_OMIT_IOS_PREVIEW,
       })
       const actual = await exercise(built, [], env)
       assert.deepEqual(actual.requests, expected.requests)
       assert.deepEqual(actual.replies, expected.replies)
     })
   }
   // Native-only groups have no TS transport. Check each full list, then
   // use the synthetic echo receiver to verify the family and exact payload.
   const groups = [
     ['android', 'CODEVALANCHE_ANDROID_TOOLS_ENABLED', 'android_device', {action:'status'}],
     ['automation', 'CODEVALANCHE_AUTOMATION_TOOLS_ENABLED', 'codevalanche_list_automations', {limit:1}],
     ['pages', 'CODEVALANCHE_PAGE_TOOLS_ENABLED', 'codevalanche_page_list', {}],
     ['reactions', 'CODEVALANCHE_REACTION_TOOL_ENABLED', 'codevalanche_react', {emoji:'like'}],
     ['missions', 'CODEVALANCHE_MISSIONS_TOOLS_ENABLED', 'missions_list_agents', {}],
   ] as const
   for (const [kind, flag, tool, args] of groups) {
     await t.test('native capability isolation: ' + kind, async () => {
       requests.length = 0
       mode = 'echo'
       const child = rpc(built, [], {...transport, [flag]:'1'})
       try {
         child.send(message(1, 'tools/list'))
         assert.deepEqual((await child.answer(1)).result.tools, catalog[kind])
         child.send(message(2, 'tools/call', {name:tool, arguments:args}))
         const expected = {kind, tool, arguments:args, callId:'2', callNonce:'<nonce>'}
         assert.deepEqual((await child.answer(2)).result.structuredContent, expected)
         for (const name of ['ios_preview', 'codevalanche_step_done', ...groups.map(g => g[2]).filter(n => n !== tool)]) {
           child.send(message(name, 'tools/call', {name}))
           assert.deepEqual((await child.answer(name)).error, {code:-32602, message:'Unknown Codevalanche MCP tool'})
         }
         assert.deepEqual(requests.map(normalized), [expected])
       } finally { await child.stop() }
     })
   }
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await plan.cleanup();await reset();if(old===undefined)delete process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR;else process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR=old;await rm(root,{recursive:true,force:true})}
})

test('compiled native catalog must equal TS exports', async () => {
  const source = new URL('../../desktop/native/rust/codevalanche-claude-permission-bridge/src/catalog.json', import.meta.url)
  assert.deepEqual(JSON.parse(await readFile(source, 'utf8')), catalog)
})
