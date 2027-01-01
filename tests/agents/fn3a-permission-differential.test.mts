import '../_helpers/codevalancheTestSandboxIsolate.mts'
import './fn3a-permission-catalog.test.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { gradeObservation, prepareRustSatellite, satelliteSpawnEnvironment, startSatelliteProcess } from "../helpers/rustSatelliteHarness.mts"
type Tool = { name: string, description: string }
const catalog = JSON.parse(await readFile(new URL('../../desktop/native/rust/codevalanche-claude-permission-bridge/src/catalog.json', import.meta.url), 'utf8')) as
  Record<'computer' | 'browser' | 'peer' | 'preview' | 'android' | 'wake' | 'automation' | 'supabase' | 'missions' | 'pages' | 'reactions', Tool[]>
  & { summaries: Record<string, string>, guide: Tool & { inputSchema: { properties: { name: { enum: string[] } } } } }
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

/** The tools one set of flags offers, in the order the server lists them, and the kind each call travels under. */
function offer(env: Record<string, string>) {
  const on = (name: string) => env[`CODEVALANCHE_${name}_ENABLED`] === '1'
  const groups = [
    ['computer', 'computer_use', on('COMPUTER_USE')], ['browser', 'browser', on('BROWSER_TOOLS')], ['peer', 'peer', on('PEER_TOOLS')],
    ['preview', 'preview', on('PREVIEW_TOOLS')], ['wake', 'wake', on('WAKE_TOOLS')], ['supabase', 'supabase', on('SUPABASE')],
  ] as const
  const hidden = new Set([
    ...(on('BROWSER_SCREENSHOT') ? [] : ['browser_screenshot']), ...(on('VERCEL_PUBLISH') ? [] : ['vercel_publish']), ...(on('MONITOR_TOOLS') ? [] : ['monitor_start']),
  ])
  return groups.filter(([, , enabled]) => enabled)
    .flatMap(([group, kind]) => catalog[group].filter(tool => !hidden.has(tool.name)).map(tool => ({ kind, tool })))
}
/** With progressive tools the long descriptions are shortened and one guide tool gives them back. */
function listing(env: Record<string, string>) {
  const tools = offer(env).map(({tool}) => tool)
  if (env.CODEVALANCHE_PROGRESSIVE_TOOLS !== '1') return tools
  const guide = structuredClone(catalog.guide)
  guide.inputSchema.properties.name.enum = tools.map(tool => tool.name).filter(name => Object.hasOwn(catalog.summaries, name))
  return [...tools.map(tool => ({...tool, description: catalog.summaries[tool.name] ?? tool.description})), guide]
}

test('the native stdio server lists, dispatches, refuses, explains and cancels only what its run was offered',{timeout:60000},async(t)=>{
 const built = await binary
 const requests:any[]=[];const pending=new Map<string,any>();let mode='echo'
 const server=createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{assert.equal(req.headers.authorization,'Bearer fixture-token');const value=JSON.parse(body);requests.push(value);res.setHeader('content-type','application/json');if(mode==='malformed'){res.end('invalid json');return}if(value.kind==='computer_use_cancel'){const waiting=pending.get(value.callNonce);waiting?.end(JSON.stringify({isError:true,content:[{type:'text',text:'interrupted'}]}));res.end('{"ok":true}');return}if(mode==='wait'){pending.set(value.callNonce,res);return}if(mode==='refused'){res.statusCode=500;res.end('{"message":"refused"}');return}res.end(JSON.stringify({content:[{type:'text',text:'approved'}],structuredContent:normalized(value)}))})})
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const port=(server.address() as any).port
 const transport={CODEVALANCHE_PERMISSION_URL:`http://127.0.0.1:${port}/permission`,CODEVALANCHE_PERMISSION_TOKEN:'fixture-token'}
 // The whole wire transcript is kept, so a missing, duplicated or reordered
 // request fails the comparison.
 async function exercise(env: Record<string, string>) {
   const session = rpc(built, [], env)
   const replies: any[] = []
   const expected: unknown[] = []
   const echoed = (kind: string, tool: string, args: unknown, id: string) => ({kind, tool, arguments:args, callId:id, callNonce:'<nonce>'})
   requests.length = 0
   pending.clear()
   mode = 'echo'
   async function exchange(value: ReturnType<typeof message>) {
     session.send(value)
     const reply = await session.answer(value.id)
     replies.push(reply)
     return reply
   }
   try {
     await exchange(message(1, 'initialize'))
     assert.deepEqual((await exchange(message(2, 'tools/list'))).result, {tools:listing(env)})
     for (const name of ['ios_preview', 'codevalanche_step_done', 'android_device', 'missions_start_agents', 'codevalanche_list_automations']) {
       const allowed = name === 'codevalanche_step_done' && env.CODEVALANCHE_PEER_TOOLS_ENABLED === '1'
       const before = requests.length
       await exchange(message('cap-' + name, 'tools/call', {name, arguments:{step:1, done:false}}))
       if (allowed) {
         expected.push(echoed('peer', name, {step:1, done:false}, 'cap-' + name))
         assert.equal(requests.length, before + 1)
         assert.equal(requests[before].kind, 'peer')
         assert.equal(requests[before].tool, name)
         assert.deepEqual(requests[before].arguments, {step:1, done:false})
       } else {
         assert.deepEqual((replies.at(-1) as { error: unknown }).error, {code:-32602, message:'Unknown Codevalanche MCP tool'})
         assert.equal(requests.length, before, 'unoffered tool reached the host: ' + name)
       }
     }
     assert.deepEqual((await exchange(message(3, 'absent'))).error, {code:-32601, message:'Method not found'})
     assert.deepEqual((await exchange(message('unknown', 'tools/call', {name:'absent'}))).error, {code:-32602, message:'Unknown Codevalanche MCP tool'})
     session.send('{broken')
     session.send({method:'notifications/initialized'})
     if (env.CODEVALANCHE_COMPUTER_USE_ENABLED === '1') {
       for (const [kind, tools] of [['computer_use', catalog.computer], ['browser', catalog.browser], ['peer', catalog.peer], ['preview', catalog.preview], ['wake', catalog.wake], ['supabase', catalog.supabase]] as const) {
         const name = tools[0].name
         const answered = echoed(kind, name, {sample:true}, 'call-' + name)
         expected.push(answered)
         assert.deepEqual((await exchange(message('call-' + name, 'tools/call', {name, arguments:{sample:true}}))).result,
           {content:[{type:'text', text:'approved'}], structuredContent:answered})
       }
       mode = 'refused'
       expected.push(echoed('peer', catalog.peer[0].name, {}, 'refused'))
       assert.deepEqual((await exchange(message('refused', 'tools/call', {name:catalog.peer[0].name}))).result,
         {isError:true, content:[{type:'text', text:'{"message":"refused"}'}]})
       mode = 'echo'
       if (env.CODEVALANCHE_PROGRESSIVE_TOOLS === '1') {
         for (const name of [catalog.computer[0].name, 'codevalanche_step_done', 'ios_preview', ' absent ']) {
           const wanted = name.trim()
           const known = offer(env).map(({tool}) => tool)
           const tool = known.find(tool => tool.name === wanted)
           assert.deepEqual((await exchange(message(name, 'tools/call', {name:'read_tool_guide', arguments:{name}}))).result, tool
             ? {content:[{type:'text', text:`${wanted}\n\n${tool.description}`}]}
             : {isError:true, content:[{type:'text', text:`Unknown Codevalanche tool. Known tools: ${known.map(tool => tool.name).join(', ')}.`}]})
         }
       }
       mode = 'wait'
       const id = 'cancel'
       expected.push(echoed('computer_use', catalog.computer[0].name, {}, id), {kind:'computer_use_cancel', callNonce:'<nonce>'})
       session.send(message(id, 'tools/call', {name:catalog.computer[0].name, arguments:{}}))
       const deadline = performance.now() + 10_000
       while (!requests.some(x => x.callId === id)) {
         assert.ok(performance.now() < deadline, 'missing permission request before cancellation')
         await new Promise(resolve => setTimeout(resolve, 10))
       }
       session.send({method:'notifications/cancelled', params:{requestId:id}})
       const cancelled = await session.answer(id)
       assert.deepEqual(cancelled.result, {isError:true, content:[{type:'text', text:'interrupted'}]})
     }
   } finally {
     await session.stop()
   }

   assert.deepEqual(requests.map(normalized), expected)
   return replies
 }
 try {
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
       const replies = await exercise(env)
       assert.equal(new Set(replies.map(reply => reply.id)).size, replies.length)
     })
   }
   // The other groups travel alone: the full list, then the family and the
   // exact payload at the synthetic echo receiver.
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
       // Task suggestions are listed beside the reaction only where offered.
       const child = rpc(built, [], {...transport, [flag]:'1', CODEVALANCHE_TASK_SUGGESTIONS_ENABLED:'1'})
       try {
         child.send(message(1, 'tools/list'))
         // The reaction alone is offered without Claude Code's search step.
         assert.deepEqual((await child.answer(1)).result.tools, catalog[kind].map(row => row.name === 'codevalanche_react' ? {...row, _meta:{'anthropic/alwaysLoad':true}} : row))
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
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()))}
})
