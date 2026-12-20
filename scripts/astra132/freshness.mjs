/** Controlled transport comparison, not a second implementation of business state. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import {spawn} from 'node:child_process'
import {build} from 'esbuild'
import {chromium} from '@playwright/test'
const options=Object.fromEntries(Array.from({length:(process.argv.length-2)/2},(_,i)=>[process.argv[2+2*i].replace(/^--/,''),process.argv[3+2*i]]))
const output=path.resolve(options.output??'audit/ASTRA-132/freshness'),runs=Number(options.runs??3)
const root=await fs.mkdtemp(path.join(os.tmpdir(),'astra132-freshness-'));await fs.mkdir(output,{recursive:true})
const sources=[{source:'settings',ms:5000},{source:'updates',ms:500},{source:'unread',ms:10000},{source:'running',ms:15000},{source:'automations',ms:30000}]
const bundle=await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
 import React from 'react';import{createRoot}from'react-dom/client';
 import{getStateNotificationClient,observeWithStateNotifications}from'./lib/desktop/notifications/stateNotificationClient';
 import{startCompletionScheduledBrowserPoll}from'./lib/ui/browserTimer';
 const sources=${JSON.stringify(sources)};window.observations={};window.healthy=()=>getStateNotificationClient().healthy();
 function Source({source,ms}){const[value,setValue]=React.useState(null);React.useLayoutEffect(()=>{if(value!==null)window.observations[source]={value,at:Date.now()}},[value]);React.useEffect(()=>{
   const read=async()=>{const result=await getStateNotificationClient().read(source,'fixture-identity',async()=>{const response=await fetch('/api/state/'+source);return response.json()});setValue(result.value)};
   return observeWithStateNotifications(source,()=>{void read()},()=>startCompletionScheduledBrowserPoll(read,ms));
 },[source,ms]);return <output data-source={source}>{String(value)}</output>}
 createRoot(document.getElementById('root')).render(<>{sources.map(s=><Source key={s.source} {...s}/>)}</>);
 `},bundle:true,write:false,format:'iife',platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'}})
const script=bundle.outputFiles[0].text
const server=http.createServer(async(req,res)=>{try{const name=req.url?.split('/api/state/')[1];if(name){res.setHeader('content-type','application/json');res.end(await fs.readFile(path.join(root,name+'.json')))}else{res.setHeader('content-type','text/html');res.end('<html '+(req.url?.includes('native=1')?'data-codevalanche-node-on-demand="1"':'')+'><body><div id="root"></div><script>'+script+'</script></body></html>')}}catch{res.statusCode=500;res.end('{}')}})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`
const binary=path.resolve(options.host??'tests/rust/astra132-notifications/target/debug/astra132-state-host'+(process.platform==='win32'?'.exe':'')),control=path.join(root,'control.json')
for(const {source} of sources)await fs.writeFile(path.join(root,source+'.json'),JSON.stringify({value:0,source}))
const native=spawn(binary,['--root',root,'--control-file',control,'--upstream',origin],{env:{...process.env,ASTRA132_FIXTURE_SECRET:crypto.randomBytes(32).toString('hex')},stdio:['pipe','ignore','pipe']})
let stderr='';native.stderr.on('data',data=>{stderr+=data})
let browser
const samples=[]
try{
 let binding
 for(let i=0;i<100;i++){binding=await fs.readFile(control,'utf8').then(JSON.parse).catch(()=>null);if(binding)break;await new Promise(r=>setTimeout(r,50))}
 assert.ok(binding,stderr)
 browser=await chromium.launch({headless:true})
 for(let run=0;run<runs;run++)for(const mode of ['before','after']){
   for(const {source}of sources)await fs.writeFile(path.join(root,source+'.json'),JSON.stringify({value:0,source}))
   const context=await browser.newContext({extraHTTPHeaders:mode==='after'?{'x-codevalanche-proxy-host-capability':binding.capability}:{}})
   const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message))
   await page.goto((mode==='after'?binding.origin:origin)+'/index?native='+(mode==='after'?'1':'0'))
   await page.waitForFunction(list=>list.every(source=>window.observations[source]?.value===0),sources.map(s=>s.source))
   if(mode==='after')await page.waitForFunction(()=>window.healthy())
   await page.waitForTimeout(20)
   const changedAt=Date.now()
   await Promise.all(sources.map(async({source})=>{const stage=path.join(root,source+'.tmp');await fs.writeFile(stage,JSON.stringify({value:1,source}));await fs.rename(stage,path.join(root,source+'.json'))}))
   await page.waitForFunction(list=>list.every(source=>window.observations[source]?.value===1),sources.map(s=>s.source),{timeout:35000})
   const observed=await page.evaluate(()=>window.observations)
   samples.push({mode,run,changedAt,latencyMs:Object.fromEntries(sources.map(({source})=>[source,observed[source].at-changedAt])),errors})
   await page.screenshot({path:path.join(output,`${mode}-${run}.png`)});await context.close()
 }
 const maximum=mode=>Object.fromEntries(sources.map(({source})=>[source,Math.max(...samples.filter(s=>s.mode===mode).map(s=>s.latencyMs[source]))]))
 const before=maximum('before'),after=maximum('after')
 const report={scope:'Controlled source payloads, real Node HTTP reads, production Rust proxy/SSE/metadata observer, actual shared renderer driver and React commit. Business projections are verified separately.',node:process.version,browser:browser.version(),hostSha256:crypto.createHash('sha256').update(await fs.readFile(binary)).digest('hex'),runs,sources,samples,maximumObservedMs:{before,after}}
 await fs.writeFile(path.join(output,'report.json'),JSON.stringify(report,null,2)+'\n')
 for(const{source}of sources)assert.ok(after[source]<=before[source],`${source}: ${after[source]} > ${before[source]}`)
 for(const sample of samples)assert.deepEqual(sample.errors,[])
 console.log(JSON.stringify(report.maximumObservedMs))
}finally{if(browser)await browser.close();native.stdin.end('\n');await new Promise(r=>native.once('exit',r));await new Promise(r=>server.close(r));await fs.rm(root,{recursive:true,force:true})}
