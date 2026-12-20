import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium } from '@playwright/test'

// Linux scheduling entries include preemptions and are a wakeup proxy.
// Boundary snapshots cover surviving threads, not processes that exit mid-sample.
async function counters(roots) {
 const processes = new Map()
 for (const name of await readdir('/proc')) {
  if (!/^\d+$/.test(name)) continue
  try {
   const raw = await readFile(`/proc/${name}/stat`, 'utf8'), rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
   processes.set(Number(name), { parent: Number(rest[1]), args: (await readFile(`/proc/${name}/cmdline`, 'utf8')).replaceAll('\0',' ') })
  } catch {}
 }
 const result = new Map()
 for (const [pid, proc] of processes) {
  let ancestor = pid, group = null
  const visited = new Set()
  while (processes.has(ancestor) && !visited.has(ancestor)) {
   visited.add(ancestor)
   if (roots.has(ancestor)) { group=roots.get(ancestor); break }
   ancestor=processes.get(ancestor).parent
  }
  if (!group) continue
  if (group === 'next' && pid !== [...roots].find(([,value])=>value==='next')[0]) group='native-sidecar'
  if (group === 'chromium' && proc.args.includes('--type=renderer')) group='renderer'
  try {
   for (const tid of await readdir(`/proc/${pid}/task`)) {
    const [cpu,,entries] = (await readFile(`/proc/${pid}/task/${tid}/schedstat`,'utf8')).trim().split(/\s+/).map(Number)
    result.set(`${pid}/${tid}`, {group,cpu,entries})
   }
  } catch {}
 }
 return result
}
async function sample(roots, ms) {
 const before=await counters(roots), start=performance.now()
 await new Promise(resolve=>setTimeout(resolve,ms))
 const after=await counters(roots), seconds=(performance.now()-start)/1000, groups={}
 for(const [tid,value] of after) {
  const prior=before.get(tid)
  if(!prior || prior.group!==value.group) continue
  const sum=groups[value.group]??={cpuNs:0,schedulingEntries:0,threads:0}
  sum.cpuNs+=Math.max(0,value.cpu-prior.cpu);sum.schedulingEntries+=Math.max(0,value.entries-prior.entries);sum.threads++
 }
 for(const value of Object.values(groups)) {
  value.cpuPercentOneCore=Number((value.cpuNs/1e9/seconds*100).toFixed(4))
  value.schedulingEntriesPerSecond=Number((value.schedulingEntries/seconds).toFixed(4))
 }
 const matchedThreads=[...after.keys()].filter(tid=>before.has(tid)).length
 return {seconds,groups,coverage:{startThreads:before.size,endThreads:after.size,matchedThreads,arrivedThreads:after.size-matchedThreads,departedThreads:before.size-matchedThreads}}
}

export async function measureIdle({serverRoot=path.resolve('.next/standalone'),output,soakMs=0,sampleMs=30_000,settleMs=60_000,headless=false,check=false}={}) {
 assert.equal(process.platform,'linux','Linux /proc is required')
 assert.equal(process.version,'v24.18.1','Use repository Node version')
 if(output)await mkdir(path.dirname(output),{recursive:true})
 const profile=await mkdtemp(path.join(os.tmpdir(),'astra57-idle-'))
 const secret=randomBytes(32).toString('hex'), launch=randomBytes(32).toString('hex')
 const port=String(20_000+Math.floor(Math.random()*20_000)), origin=`http://127.0.0.1:${port}`
 const env={...process.env,NODE_ENV:'production',PORT:port,HOSTNAME:'127.0.0.1',NEXT_TELEMETRY_DISABLED:'1',CODEVALANCHE_IDENTITY_ADAPTER:'desktop-cookie',CODEVALANCHE_SESSION_SECRET:secret,CODEVALANCHE_DESKTOP_LAUNCH_TOKEN:launch,CODEVALANCHE_DESKTOP_USER_DATA_DIR:profile,CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH:path.resolve('desktop/native/rust/target/release/codevalanche-native-host'),CODEVALANCHE_CONTAINED_FS_PROBE_EXE:path.resolve('desktop/native/rust/target/release/codevalanche-contained-fs-probe'),CODEVALANCHE_WORKSPACE_ROOT:path.join(profile,'workspaces'),CODEVALANCHE_AGENT_EVENT_LOG_ROOT:path.join(profile,'journal'),CODEVALANCHE_AUDIT_LOCAL_CHAIN:'1',CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT:path.join(profile,'audit')}
 const server=spawn(process.execPath,[path.join(serverRoot,'server.js')],{cwd:serverRoot,env,stdio:['ignore','pipe','pipe']})
 let log='';server.stdout.on('data',chunk=>{log=(log+chunk).slice(-16000)});server.stderr.on('data',chunk=>{log=(log+chunk).slice(-16000);if(process.env.ASTRA57_DIAGNOSTICS==='1')console.error(String(chunk).replaceAll(secret,'[redacted]').replaceAll(launch,'[redacted]'))})
 let browserProcess,browser,coverProcess
 const report={node:process.version,platform:process.platform,startedAt:new Date().toISOString(),metric:'CPU and scheduling entries from per-thread schedstat for surviving observed threads; wakeup proxy includes preemptions, excludes transient/exited threads',profile:'isolated, no agent, no projects or AI credentials',settleMs,states:[],native:'Only observed native children are measured; absent binaries are NERULAT, never zero.'}
 try {
  for(let attempt=0;;attempt++) {
   try { const response=await fetch(origin+'/api/codevalanche/auth/session',{headers:{'x-codevalanche-desktop-launch-token':launch},signal:AbortSignal.timeout(5000)});if(response.status<500) break } catch {}
   if(attempt>=120 || server.exitCode!==null) throw Error('Production server did not start: '+log.replaceAll(secret,'[redacted]').replaceAll(launch,'[redacted]'))
   await new Promise(resolve=>setTimeout(resolve,500))
  }
  // Playwright's default focus emulation forces visible even after X11 iconifies
  // a window. Attach to a normal Chromium without those default overrides.
  const chromeProfile=path.join(profile,'chromium')
  browserProcess=spawn(chromium.executablePath(),['--remote-debugging-port=0','--user-data-dir='+chromeProfile,'--no-sandbox','--no-first-run','--no-default-browser-check','--disable-dev-shm-usage',...(headless?['--headless=new']:[]),'about:blank'],{env:{...process.env,DISPLAY:process.env.DISPLAY||':99'},stdio:'ignore'})
  let debuggingPort
  for(let attempt=0;attempt<100;attempt++) {
   try {debuggingPort=(await readFile(path.join(chromeProfile,'DevToolsActivePort'),'utf8')).split('\n')[0];break} catch {await new Promise(resolve=>setTimeout(resolve,100))}
  }
  assert.ok(debuggingPort,'Chromium did not expose its local debugging port')
  browser=await chromium.connectOverCDP('http://127.0.0.1:'+debuggingPort,{noDefaults:true})
  const context=browser.contexts()[0]
  await context.setExtraHTTPHeaders({'x-codevalanche-desktop-launch-token':launch})
  const claims={tenantId:'local-dev',userId:'local-user',groups:['owner'],provider:'local',source:'local-dev',expiresAt:new Date(Date.now()+86400_000).toISOString()}
  const payload=Buffer.from(JSON.stringify({claims,jti:randomBytes(16).toString('hex'),issuedAtMs:Date.now()})).toString('base64url')
  const cookie=payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url')
  await context.addCookies([{name:'codevalanche_session',value:cookie,url:origin}])
  const page=await context.newPage()
  const errors=[],requests={}
  page.on('pageerror',error=>errors.push(error.message))
  page.on('request',request=>{const url=new URL(request.url());if(url.pathname.startsWith('/api/')) requests[url.pathname]=(requests[url.pathname]||0)+1})
  const navigation = await page.goto(origin+'/studio',{waitUntil:'load'})
  if (navigation?.status() !== 200) throw Error('Studio HTTP '+navigation?.status()+': '+log.replaceAll(secret,'[redacted]').replaceAll(launch,'[redacted]'))
  await page.waitForTimeout(settleMs)
  report.title=await page.title();report.url=new URL(page.url()).pathname
  report.bodyExcerpt=(await page.locator('body').innerText()).slice(0,1800)
  report.errors=errors
  assert.equal(report.url,'/studio','Measurement must reach Studio')
  const session=await context.request.get(origin+'/api/codevalanche/auth/session')
  assert.equal(session.status(),200,'Measure an authenticated Studio, not a refusal screen')
  assert.ok(!/Sign in to continue|Application error|Internal Server Error/i.test(report.bodyExcerpt),'Studio is blocked')
  const roots=new Map([[server.pid,'next'],[browserProcess.pid,'chromium']])
  const record=async state=>{
   const before={...requests}, {visibility,focused}=await page.evaluate(()=>({visibility:document.visibilityState,focused:document.hasFocus()}))
   const value=await sample(roots,sampleMs)
   const apiRequests=Object.fromEntries(Object.entries(requests).map(([url,count])=>[url,count-(before[url]||0)]).filter(([,count])=>count))
   const result={state,at:new Date().toISOString(),visibility,focused,...value,apiRequests}
   report.states.push(result);if(output)await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(result))
   return result
  }
  await page.bringToFront();await record('foreground-idle')
  coverProcess=spawn('python3',['-c',`
import ctypes,sys
x=ctypes.CDLL('libX11.so.6')
x.XOpenDisplay.restype=ctypes.c_void_p
x.XDefaultRootWindow.argtypes=[ctypes.c_void_p];x.XDefaultRootWindow.restype=ctypes.c_ulong
x.XCreateSimpleWindow.argtypes=[ctypes.c_void_p,ctypes.c_ulong,ctypes.c_int,ctypes.c_int,ctypes.c_uint,ctypes.c_uint,ctypes.c_uint,ctypes.c_ulong,ctypes.c_ulong];x.XCreateSimpleWindow.restype=ctypes.c_ulong
x.XStoreName.argtypes=[ctypes.c_void_p,ctypes.c_ulong,ctypes.c_char_p]
x.XMapRaised.argtypes=[ctypes.c_void_p,ctypes.c_ulong];x.XSync.argtypes=[ctypes.c_void_p,ctypes.c_int]
x.XCloseDisplay.argtypes=[ctypes.c_void_p]
d=x.XOpenDisplay(None)
if not d:raise RuntimeError('X11 display unavailable')
w=x.XCreateSimpleWindow(d,x.XDefaultRootWindow(d),0,0,1600,1000,0,0,0)
x.XStoreName(d,w,b'ASTRA57 external cover');x.XMapRaised(d,w);x.XSync(d,0)
print(w,flush=True)
sys.stdin.buffer.read();x.XCloseDisplay(d)
`],{env:{...process.env,DISPLAY:process.env.DISPLAY||':99'},stdio:['pipe','pipe','pipe']})
  await new Promise((resolve,reject)=>{const deadline=setTimeout(()=>reject(Error('External X11 cover did not start')),10000);coverProcess.stdout.once('data',()=>{clearTimeout(deadline);resolve()});coverProcess.once('exit',code=>{clearTimeout(deadline);reject(Error('External X11 cover exited: '+code))})})
  await page.waitForTimeout(2000)
  assert.equal(await page.evaluate(()=>document.hasFocus()),false,'The external window must own focus')
  await record('background-window')
  await page.bringToFront()
  const cdp=await context.newCDPSession(page), {windowId}=await cdp.send('Browser.getWindowForTarget')
  await cdp.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'minimized'}})
  await page.waitForTimeout(2000)
  let background
  if(await page.evaluate(()=>document.visibilityState)==='hidden') background=await record('minimized')
  else report.states.push({state:'minimized',status:'NERULAT: window manager did not minimize Chromium'})
  if(soakMs>0) {
   if(!background) throw Error('A hidden minimized window is required for the soak')
   const deadline=Date.now()+soakMs
   while(Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,Math.min(30_000,deadline-Date.now()))); console.log('Idle soak remaining seconds:',Math.max(0,Math.round((deadline-Date.now())/1000)))}
   await record('after-30-minutes-background')
  }
  if(check) assertIdleSchedulingBudget(report)
  return report
 } finally {
  if(output)await writeFile(output,JSON.stringify(report,null,2)+'\n')
  coverProcess?.stdin.end();coverProcess?.kill('SIGTERM')
  await browser?.close().catch(()=>{});browserProcess?.kill('SIGTERM')
  server.kill('SIGTERM'); await new Promise(resolve=>{if(server.exitCode!==null)return resolve();server.once('exit',resolve);setTimeout(()=>{server.kill('SIGKILL');resolve()},5000).unref()})
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100})
 }
}
export function assertIdleSchedulingBudget(report) {
 const hidden=report.states.filter(sample=>sample.visibility==='hidden'&&sample.groups)
 assert.ok(hidden.length>0,'A hidden sample is required for the idle budget')
 for(const sample of report.states.filter(value=>(value.state==='foreground-idle'||value.state==='background-window'&&value.visibility!=='hidden')&&value.groups)) {
  const renderer=sample.groups.renderer
  assert.ok(renderer,`${sample.state}: renderer missing`)
  assert.ok(renderer.cpuPercentOneCore<=2&&renderer.schedulingEntriesPerSecond<=150,`${sample.state}: renderer foreground idle budget exceeded: ${renderer.cpuPercentOneCore}% CPU, ${renderer.schedulingEntriesPerSecond} scheduling entries/s`)
 }
 const limits={next:15,renderer:20,chromium:50,'native-sidecar':2}
 for(const sample of hidden) {
  for(const required of ['next','renderer','chromium']) assert.ok(sample.groups[required],`${sample.state}: ${required} missing`)
  for(const [name,group] of Object.entries(sample.groups)) {
   assert.ok(name in limits,`${sample.state}: unclassified process group ${name}`)
   assert.ok(Number.isFinite(group.schedulingEntriesPerSecond),`${sample.state}: invalid ${name} scheduling rate`)
   assert.ok(Number.isFinite(group.cpuPercentOneCore),`${sample.state}: invalid ${name} CPU measurement`)
   assert.ok(group.cpuPercentOneCore<=1,`${sample.state}: ${name} idle CPU budget exceeded: ${group.cpuPercentOneCore}% > 1% of one core`)
   assert.ok(group.schedulingEntriesPerSecond<=limits[name],`${sample.state}: ${name} idle scheduling budget exceeded: ${group.schedulingEntriesPerSecond}/s > ${limits[name]}/s`)
  }
 }
}

export { sample as sampleLinuxProcessIdle }

if(process.argv[1]===import.meta.filename) {
 const [output='test-results/astra57-idle.json']=process.argv.slice(2)
 await measureIdle({output,serverRoot:process.env.ASTRA57_SERVER_ROOT||path.resolve('.next/standalone'),soakMs:Number(process.env.ASTRA57_SOAK_MS||0),sampleMs:Number(process.env.ASTRA57_SAMPLE_MS||30000),headless:process.env.ASTRA57_HEADLESS==='1',check:process.env.ASTRA57_CHECK==='1'})
}
