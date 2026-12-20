/** Real browser + production proxy/Node census; disposable local profile only. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'
import { summarizeReceipts } from '../astra126/measurement.mjs'
const options = Object.fromEntries(Array.from({length:(process.argv.length-2)/2},(_,i)=>[process.argv[2+i*2].replace(/^--/,''),process.argv[3+i*2]]))
const output=path.resolve(options.output), serverRoot=path.resolve(options.server), host=path.resolve(options.host), staticRoot=path.resolve(options.static)
const durationMs=Number(options.duration ?? 600000)
assert.ok(Number.isSafeInteger(durationMs) && durationMs>0)
await fs.mkdir(output,{recursive:true})
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'astra132-idle-'))
const secret=crypto.randomBytes(32).toString('hex'), token=crypto.randomBytes(32).toString('hex')
const payload=Buffer.from(JSON.stringify({claims:{tenantId:'local-dev',userId:'local-user',displayName:'Astra132 isolated measurement',email:'astra132@example.test',groups:[],provider:'codevalanche-desktop',source:'local-dev',sourceVersion:null,expiresAt:new Date(Date.now()+3600000).toISOString()},jti:crypto.randomUUID(),issuedAtMs:Date.now()})).toString('base64url')
const cookie=`${payload}.${crypto.createHmac('sha256',secret).update(payload).digest('base64url')}`
const receipts=path.join(output,'node-receipts.jsonl')
const env={...process.env,NODE_ENV:'production',CODEVALANCHE_WORKSPACE_ROOT:path.join(scratch,'workspaces'),CODEVALANCHE_DESKTOP_USER_DATA_DIR:path.join(scratch,'user-data'),CODEVALANCHE_AGENT_EVENT_LOG_ROOT:path.join(scratch,'agent-events'),CODEVALANCHE_DESKTOP_SETTINGS_PATH:path.join(scratch,'settings.json'),CODEVALANCHE_AUDIT_LOCAL_CHAIN:'1',CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT:path.join(scratch,'audit'),CODEVALANCHE_WORKSPACE_GIT_INIT:'0',CODEVALANCHE_IDENTITY_ADAPTER:'desktop-cookie',CODEVALANCHE_SESSION_SECRET:secret,CODEVALANCHE_DESKTOP_LAUNCH_TOKEN:token,ASTRA129_FIXTURE_SESSION_COOKIE:cookie,ASTRA126_RECEIPTS:receipts,NODE_OPTIONS:`--import=${path.resolve('scripts/astra126/http-observer.mjs')}`,MANAGED_ENGINE_DISABLE_SIDECAR:'1',OPENAI_API_KEY:'',ANTHROPIC_API_KEY:'',GEMINI_API_KEY:'',DEEPSEEK_API_KEY:'',ZAI_API_KEY:'',E2B_API_KEY:''}
delete env.CODEVALANCHE_ALLOW_LOCAL_DEV
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function api(origin,route,method='GET',body) {const response=await fetch(origin+route,{method,headers:{cookie:`codevalanche_session=${cookie}`,'x-codevalanche-desktop-launch-token':token,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const result=await response.json();assert.ok(response.ok && result.ok,`${method} ${route}: ${response.status} ${JSON.stringify(result)}`);return result}
async function port() {const socket=net.createServer();await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port}
let seed, native, browser, log, startedAt, endedAt, page
const browserRequests=[], errors=[]
try {
  const p=await port(), origin=`http://127.0.0.1:${p}`
  seed=spawn(process.execPath,[path.join(serverRoot,'server.js')],{cwd:serverRoot,env:{...env,PORT:String(p),HOSTNAME:'127.0.0.1'},stdio:['ignore','ignore','pipe']})
  seed.stderr.on('data',data=>{ void fs.appendFile(path.join(output,'seed.log'),data) })
  for(let i=0;i<600;i++){if(await fetch(origin+'/api/health',{headers:{'x-codevalanche-desktop-launch-token':token}}).then(r=>r.ok).catch(()=>false))break;await pause(100)}
  const project=path.join(scratch,'project');await fs.mkdir(project,{recursive:true});await fs.writeFile(path.join(project,'README.md'),'# Astra132\n')
  const workspace=(await api(origin,'/api/codevalanche/workspaces','POST',{name:'Astra132 idle project',rootDir:project,brief:'Isolated notification census',templateId:'general_code_project',fidelityMode:'close'})).workspace
  const conversation=(await api(origin,`/api/codevalanche/workspaces/${workspace.id}/conversations`,'POST',{title:'Astra132 idle conversation'})).conversation
  await api(origin,`/api/codevalanche/workspaces/${workspace.id}/conversations/${conversation.id}/messages`,'POST',{messages:[{id:crypto.randomUUID(),role:'assistant',title:'Assistant',body:'ASTRA132_IDLE_TRANSCRIPT',createdAt:new Date().toISOString(),modelId:''}]})
  seed.kill('SIGTERM');await new Promise(resolve=>seed.once('exit',resolve));seed=null
  const control=path.join(scratch,'control.json'), stateFile=path.join(scratch,'state.json')
  log=await fs.open(path.join(output,'host.log'),'w')
  native=spawn(host,['--server-root',serverRoot,'--static-root',staticRoot,'--control-file',control,'--state-file',stateFile,'--node',process.execPath],{cwd:process.cwd(),env,stdio:['pipe',log.fd,log.fd]})
  let binding
  for(let i=0;i<600;i++){binding=await fs.readFile(control,'utf8').then(JSON.parse).catch(()=>null);if(binding)break;if(native.exitCode!==null)throw Error('native fixture exited');await pause(100)}
  assert.ok(binding,'native fixture ready')
  browser=await chromium.launch({headless:true})
  const context=await browser.newContext({viewport:{width:1280,height:900},extraHTTPHeaders:{'x-codevalanche-desktop-launch-token':token,'x-codevalanche-proxy-host-capability':binding.hostCapability}})
  await context.addCookies([{name:'codevalanche_session',value:cookie,url:binding.origin,httpOnly:true,sameSite:'Lax'}])
  page=await context.newPage();page.on('pageerror',e=>errors.push(e.message))
  page.on('request',request=>{const u=new URL(request.url());if(u.pathname.startsWith('/api/') || u.pathname.includes('state-notifications'))browserRequests.push({at:Date.now(),method:request.method(),path:u.pathname})})
  await page.goto(binding.origin+`/studio?workspaceId=${workspace.id}&conversationId=${conversation.id}`,{waitUntil:'domcontentloaded',timeout:60000})
  await page.getByText('ASTRA132_IDLE_TRANSCRIPT',{exact:true}).waitFor({timeout:60000})
  await page.waitForTimeout(30000)
  await page.screenshot({path:path.join(output,'idle-start.png')})
  const startState=JSON.parse(await fs.readFile(stateFile,'utf8'))
  startedAt=Date.now();console.log(JSON.stringify({phase:'idle-start',durationMs,marker:await page.evaluate(()=>document.documentElement.getAttribute('data-codevalanche-node-on-demand'))}))
  for(let elapsed=0;elapsed<durationMs;elapsed+=30000)await page.waitForTimeout(Math.min(30000,durationMs-elapsed))
  endedAt=Date.now()
  const endState=JSON.parse(await fs.readFile(stateFile,'utf8'))
  await page.screenshot({path:path.join(output,'idle-end.png')})
  const entries=(await fs.readFile(receipts,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  const report={schema:'astra132.idle@1',platform:process.platform,node:process.version,browser:browser.version(),durationMs:endedAt-startedAt,startedAt,endedAt,scope:'Production browser + Rust proxy fixture, not installed Tauri',buildId:(await fs.readFile(path.join(serverRoot,'.next/BUILD_ID'),'utf8')).trim(),staticManifestSha256:crypto.createHash('sha256').update(await fs.readFile(path.join(staticRoot,'studio-static-manifest.json'))).digest('hex'),hostSha256:crypto.createHash('sha256').update(await fs.readFile(host)).digest('hex'),...summarizeReceipts(entries,{startedAt,endedAt}),browserRequests:browserRequests.filter(r=>r.at>=startedAt&&r.at<endedAt),errors,startState,endState}
  await fs.writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify({phase:'complete',totalNodeRequests:report.totalNodeRequests,durationMs:report.durationMs}))
} finally {
  if(browser)await browser.close()
  if(native && native.exitCode===null){native.stdin.end('\n');await Promise.race([new Promise(resolve=>native.once('exit',resolve)),pause(10000)]);if(native.exitCode===null)native.kill('SIGTERM')}
  if(seed && seed.exitCode===null)seed.kill('SIGTERM')
  await log?.close();await fs.rm(scratch,{recursive:true,force:true})
}
