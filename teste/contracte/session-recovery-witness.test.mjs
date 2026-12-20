import assert from 'node:assert/strict'
import test from 'node:test'
import {EventEmitter} from 'node:events'
import {mkdtemp,readFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {withSessionRecoveryWitness} from '../specs/helpers/session-recovery-witness.ts'

class Page extends EventEmitter {
  url(){return 'http://fixture.test/studio'}
  async exposeBinding(_name,callback){this.binding=callback}
  async addInitScript(_script,input){assert.deepEqual(Object.keys(input.expected).sort(),['conversationId','id'])}
  async evaluate(){}
  mainFrame(){return this}
}
const expected={id:'expected-project',conversationId:'expected-conversation'}
function response(body,{url='http://fixture.test/api/codevalanche-desktop/session-recovery',method='GET',status=200,length,hang=false,requestBody=null}={}){
 const bytes=Buffer.from(JSON.stringify(body));return {url:()=>url,request:()=>({method:()=>method,postData:()=>requestBody}),status:()=>status,
 headerValue:async()=>String(length??bytes.length),body:()=>hang?new Promise(()=>{}):Promise.resolve(bytes)}
}
async function fixture(){const dir=await mkdtemp(path.join(os.tmpdir(),'session-response-witness-'));const attached=[];return{dir,info:{outputPath:name=>path.join(dir,name),attach:async(name,attachment)=>attached.push({name,...attachment})},attached}}

test('projects only bounded recovery/save fields, exact same-origin routes, and new pages',async()=>{
 const f=await fixture(),page=new Page(),events=new EventEmitter(),app={page,events};const original=new Error('original assertion');
 await assert.rejects(withSessionRecoveryWitness(app,{...expected,rootDir:'SECRET PATH',credential:'TOKEN'},f.info,async()=>{
  page.emit('response',response({ok:true,configured:true,load:{state:'loaded',source:'current',snapshot:{revision:7,project:{workspaceId:expected.id},conversationId:expected.conversationId,run:{runId:'secret-run'}}},plan:{session:{project:{workspaceId:expected.id},conversationId:expected.conversationId},run:{status:'interrupted'}},draft:'SECRET',credentials:'TOKEN'}));
  page.emit('response',response({ok:true,state:'saved',revision:8},{url:'http://fixture.test/api/codevalanche-desktop/session-recovery/snapshot',method:'PUT',requestBody:JSON.stringify({project:{workspaceId:expected.id},conversationId:expected.conversationId,run:{runId:'secret-run'},draft:{body:'SECRET TOKEN'}})}));
  page.emit('response',response({ok:true,draft:'SECRET'},{url:'https://foreign.test/api/codevalanche-desktop/session-recovery'}));
  page.emit('response',response({ok:true},{url:'http://fixture.test/api/codevalanche-desktop/session-recovery/continue',method:'POST'}));
  const next=new Page();for(const listener of events.listeners('page'))await listener(next);
  next.emit('response',response({ok:true,configured:true,load:{state:'empty'},plan:{session:{project:null,conversationId:null},run:{status:'idle'}}}));
  await page.binding?.({page,frame:page},{phase:'pagehide',board:'open',boardProjectMatchesExpected:false,routeWorkspaceMatchesExpected:true,secret:'SECRET'});
  throw original;
 }),error=>error===original);
 assert.equal(f.attached.length,1);assert.ok(f.attached[0].path);assert.equal(f.attached[0].body,undefined);
 const text=await readFile(f.attached[0].path,'utf8'),value=JSON.parse(text);
 assert.equal(value.responses.length,3);assert.equal(value.responses[0].projectMatchesExpected,true);assert.equal(value.responses[0].conversationMatchesExpected,true);assert.equal(value.responses[0].runPointerPresent,true);assert.equal(value.responses[0].source,'current');assert.equal(value.responses[1].state,'saved');assert.equal(value.responses[2].state,'empty');
 assert.equal(value.responses[1].requestProjectMatchesExpected,true);assert.equal(value.responses[1].requestConversationMatchesExpected,true);assert.equal(value.responses[1].requestRunPointerPresent,true);assert.equal(value.responses[1].projectMatchesExpected,null);
 assert.deepEqual(value.window,[{page:1,phase:'pagehide',board:'open',boardProjectMatchesExpected:false,routeWorkspaceMatchesExpected:true}]);
 assert.doesNotMatch(text,/SECRET|TOKEN|secret|expected-project|expected-conversation|http:|runId|workspaceId/);
 assert.equal(page.listenerCount('response'),0);assert.equal(events.listenerCount('page'),0);
});

test('oversized bodies and event floods are bounded; successful tests attach nothing',async()=>{
 const f=await fixture(),page=new Page(),app={page,events:new EventEmitter()};let reads=0;
 await assert.rejects(withSessionRecoveryWitness(app,expected,f.info,async()=>{for(let i=0;i<140;i++){const r=response({ok:true},{length:100000});r.body=async()=>{reads++;return Buffer.alloc(100000)};page.emit('response',r)}throw new Error('original')}),/original/);
 assert.equal(f.attached.length,1,'failure attaches a path-backed witness');const value=JSON.parse(await readFile(f.attached[0].path,'utf8'));assert.equal(value.responses.length,96);assert.equal(value.truncated,true);assert.equal(reads,0);assert.equal(value.responses[0].read,'body_too_large');
 const clean=await fixture();await withSessionRecoveryWitness({page:new Page(),events:new EventEmitter()},expected,clean.info,async()=>42);assert.equal(clean.attached.length,0);
});

test('hung reads finish within the failure-only two second budget and never mask original error',async t=>{
 const f=await fixture(),page=new Page(),original=new Error('original assertion');t.mock.timers.enable({apis:['setTimeout']});
 const run=withSessionRecoveryWitness({page,events:new EventEmitter()},expected,f.info,async()=>{page.emit('response',response({ok:true},{hang:true}));throw original});
 const rejection=assert.rejects(run,error=>error===original);await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(1000);await rejection;
 assert.equal(f.attached.length,1,'failure attaches a path-backed witness');const value=JSON.parse(await readFile(f.attached[0].path,'utf8'));assert.equal(value.partial,true);
 const badInfo={outputPath(){throw new Error('diagnostic failure')},async attach(){throw new Error('diagnostic failure')}};
 await assert.rejects(withSessionRecoveryWitness({page:new Page(),events:new EventEmitter()},expected,badInfo,async()=>{throw original}),error=>error===original);
});

test('unknown/malicious fields remain null and missing response length refuses body reads',async()=>{
 const f=await fixture(),page=new Page();let reads=0;
 await assert.rejects(withSessionRecoveryWitness({page,events:new EventEmitter()},expected,f.info,async()=>{
  page.emit('response',response({ok:false,configured:'SECRET',load:{state:'SECRET',source:'C:/private',snapshot:{revision:'TOKEN'}},plan:{run:{status:'SECRET'}}},{status:503}));
  const missing=response({draft:'SECRET'});missing.headerValue=async()=>null;missing.body=async()=>{reads++;return Buffer.from('SECRET')};page.emit('response',missing);
  throw new Error('original');
 }),/original/);
 const text=await readFile(f.attached[0].path,'utf8'),value=JSON.parse(text);assert.equal(reads,0);assert.equal(value.responses[0].status,503);assert.equal(value.responses[0].state,null);assert.equal(value.responses[0].source,null);assert.equal(value.responses[0].runStatus,null);assert.equal(value.responses[1].read,'body_length_unknown');assert.doesNotMatch(text,/SECRET|TOKEN|private/);
});

test('the actual injected window reader emits only initial/pagehide enums and equality flags',async()=>{
 const f=await fixture(),page=new Page();let stored=JSON.stringify({board:'open',projectId:expected.id,secret:'TOKEN'});const handlers={};
 page.evaluate=async(script,input)=>{
  const browserWindow={addEventListener:(name,callback)=>handlers[name]=callback};browserWindow.__playlistSessionRecoveryWitness=receipt=>page.binding({page,frame:page},receipt);
  vm.runInNewContext('('+script.toString()+')(input)',{input,window:browserWindow,sessionStorage:{getItem:()=>stored},location:{search:'?workspaceId=expected-project&private=TOKEN'},URLSearchParams,Promise});
 };
 await assert.rejects(withSessionRecoveryWitness({page,events:new EventEmitter()},expected,f.info,async()=>{stored='{corrupt';handlers.pagehide();throw new Error('original')}),/original/);
 const text=await readFile(f.attached[0].path,'utf8'),value=JSON.parse(text);assert.deepEqual(value.window,[
  {page:1,phase:'document_initial',board:'open',boardProjectMatchesExpected:true,routeWorkspaceMatchesExpected:true},
  {page:1,phase:'pagehide',board:'unreadable',boardProjectMatchesExpected:false,routeWorkspaceMatchesExpected:true}
 ]);assert.doesNotMatch(text,/TOKEN|expected-project|private/);
});
