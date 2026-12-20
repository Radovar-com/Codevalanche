import assert from 'node:assert/strict'
import test from 'node:test'
import {EventEmitter} from 'node:events'
import {mkdtemp,readFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {withPermissionsWitness} from '../specs/helpers/permissions-witness.ts'

class Page extends EventEmitter {url(){return 'http://fixture.test/studio'}}
const endpoint='http://fixture.test/api/codevalanche-desktop/permissions'
function response(body,{url=endpoint,method='GET',status=503,length,hang=false}={}){
 const bytes=Buffer.from(JSON.stringify(body));return{url:()=>url,request:()=>({method:()=>method}),status:()=>status,
  headerValue:async name=>{assert.equal(name,'content-length');return String(length??bytes.length)},body:()=>hang?new Promise(()=>{}):Promise.resolve(bytes)}
}
async function fixture(){const dir=await mkdtemp(path.join(os.tmpdir(),'permissions-witness-')),attached=[];return{attached,info:{annotations:[],outputPath:name=>path.join(dir,name),attach:async(name,value)=>attached.push({name,...value})}}}

test('observes both permission parts and emits only safe request classes and allowlisted errors',async()=>{
 const page=new Page(),f=await fixture(),original=new Error('original journey assertion')
 await assert.rejects(withPermissionsWitness(page,f.info,async()=>{
  const query=new URLSearchParams({boot:'1',harnessId:'codex',connectionId:'0123456789abcdef'.repeat(2),workspaceRoot:'C:/PRIVATE',modelChoice:JSON.stringify({options:{nativeSourceRef:'SECRET_SOURCE'},account:'SECRET_ACCOUNT'})})
  page.emit('response',response({ok:false,error:'codex_permissions_unavailable',details:'SECRET_TOKEN',stdout:'SECRET_PROMPT'},{url:endpoint+'?'+query}));
  page.emit('response',response({ok:false,error:'SECRET_ERROR'},{url:endpoint+'?part=harness-mode&harnessId=claude-code&connectionId=cvconn_SECRET_ID'}));
  page.emit('response',response({ok:true,catalog:{private:'SECRET'}},{url:endpoint+'?harnessId=arbitrary_SECRET',status:200}));
  throw original
 }),error=>error===original)
 assert.equal(f.attached.length,1);assert.ok(f.attached[0].path);assert.equal(f.attached[0].body,undefined)
 const text=await readFile(f.attached[0].path,'utf8'),value=JSON.parse(text)
 assert.equal(value.responses.length,3)
 assert.deepEqual(value.responses[0],{status:503,part:'catalog',boot:true,harness:'codex',connectionClass:'legacy_hex',modelChoicePresent:true,sourceRefPresent:true,read:'projected',error:'codex_permissions_unavailable'})
 assert.equal(value.responses[1].part,'harness-mode');assert.equal(value.responses[1].connectionClass,'configured');assert.equal(value.responses[1].error,'unrecognized')
 assert.equal(value.responses[2].harness,'other');assert.equal(value.responses[2].error,null)
 assert.doesNotMatch(text,/SECRET|PRIVATE|abcdef|http:|workspaceRoot|account|stdout|prompt/i)
 assert.equal(page.listenerCount('response'),0)
})

test('foreign routes/methods are ignored and successful journeys never attach',async()=>{
 const page=new Page(),f=await fixture()
 await assert.rejects(withPermissionsWitness(page,f.info,async()=>{
  for(const options of [{url:'https://foreign.test/api/codevalanche-desktop/permissions'},{url:endpoint+'/extra'},{method:'POST'}])page.emit('response',response({error:'SECRET'},options))
  throw new Error('original')
 }),/original/)
 assert.equal(f.attached.length,1);assert.deepEqual(JSON.parse(await readFile(f.attached[0].path,'utf8')).responses,[])
 const clean=await fixture();assert.equal(await withPermissionsWitness(new Page(),clean.info,async()=>42),42);assert.deepEqual(clean.attached,[])
})

test('body/event bounds and diagnostic failure preserve the original journey error',async t=>{
 const page=new Page(),f=await fixture();let reads=0
 await assert.rejects(withPermissionsWitness(page,f.info,async()=>{for(let i=0;i<80;i++){const r=response({error:'SECRET'},{length:100000});r.body=async()=>{reads++;return Buffer.alloc(100000)};page.emit('response',r)}throw new Error('original')}),/original/)
 assert.equal(f.attached.length,1);const value=JSON.parse(await readFile(f.attached[0].path,'utf8'));assert.equal(value.responses.length,32);assert.equal(value.truncated,true);assert.equal(reads,0);assert.equal(value.responses[0].read,'body_too_large')
 t.mock.timers.enable({apis:['setTimeout']});const pending=await fixture(),hung=new Page(),original=new Error('original assertion')
 const result=withPermissionsWitness(hung,pending.info,async()=>{hung.emit('response',response({ok:false},{hang:true}));throw original});const rejected=assert.rejects(result,error=>error===original)
 await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(1000);await rejected
 assert.equal(pending.attached.length,1);assert.equal(JSON.parse(await readFile(pending.attached[0].path,'utf8')).partial,true)
 const broken={annotations:[],outputPath(){throw new Error('SECRET diagnostic error')},async attach(){throw new Error('SECRET diagnostic error')}}
 await assert.rejects(withPermissionsWitness(new Page(),broken,async()=>{throw original}),error=>error===original);assert.equal(broken.annotations[0]?.type,'warning');assert.doesNotMatch(JSON.stringify(broken.annotations),/SECRET/)
})

test('an attachment that never settles cannot extend failure handling beyond two seconds',async t=>{
 const page=new Page(),f=await fixture(),original=new Error('original assertion');let signal
 const attaching=new Promise(resolve=>{signal=resolve});f.info.attach=async()=>{signal();return new Promise(()=>{})}
 t.mock.timers.enable({apis:['setTimeout']})
 const result=withPermissionsWitness(page,f.info,async()=>{throw original}),rejected=assert.rejects(result,error=>error===original)
 await attaching;t.mock.timers.tick(2000);await rejected
 assert.equal(f.info.annotations[0]?.type,'warning');assert.equal(page.listenerCount('response'),0)
})

test('unbounded or malformed input stays partial and never exports raw query or payload values',async()=>{
 const page=new Page(),f=await fixture();let reads=0
 await assert.rejects(withPermissionsWitness(page,f.info,async()=>{
  const missing=response({error:'SECRET'});missing.headerValue=async()=>null;missing.body=async()=>{reads++;return Buffer.from('SECRET')};page.emit('response',missing)
  page.emit('response',response({error:{secret:'SECRET'}},{url:endpoint+'?modelChoice='+encodeURIComponent('SECRET'.repeat(1000))+'&connectionId=PRIVATE_ID&harnessId=PRIVATE_HARNESS'}))
  throw new Error('original')
 }),/original/)
 const text=await readFile(f.attached[0].path,'utf8'),value=JSON.parse(text);assert.equal(reads,0);assert.equal(value.partial,true);assert.equal(value.responses[0].read,'body_length_unknown');assert.equal(value.responses[1].sourceRefPresent,null);assert.equal(value.responses[1].error,'unrecognized');assert.doesNotMatch(text,/SECRET|PRIVATE|modelChoice=/)
})
