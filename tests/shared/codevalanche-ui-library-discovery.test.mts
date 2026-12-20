import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {serveCatalog} from '../../tools/design-review/catalog-server.mjs';

const companyOrigin='http://127.0.0.1:43127';
const families=['Button','Switch','Input','Textarea','SearchField','SegmentedControl','DropdownMenu','ContextMenu','Select','Dialog','ConfirmDialog','Tooltip','Spinner','Skeleton'];
const discoveryModule=new URL('../../tools/design-review/catalog-discovery.mjs',import.meta.url);
async function discover(options:{root:string;origin:string}) {
  assert.equal(await fs.access(fileURLToPath(discoveryModule)).then(()=>true,()=>false),true,'Codevalanche owns an executable discovery reader');
  const {readCatalogDiscovery}=await import(discoveryModule.href);
  return readCatalogDiscovery(options);
}
async function sourceFingerprint(root:string) {
  const module=await import(discoveryModule.href);
  return module.catalogSourceFingerprint(root);
}
async function fixture(t:{after:(fn:()=>Promise<void>)=>void}) {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cv-catalog-discovery-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const root=path.join(directory,'product'),output=path.join(directory,'catalog');
  await fs.mkdir(root);await fs.mkdir(output);
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','--initial-branch=main');
  await fs.writeFile(path.join(root,'README.md'),'Isolated product fixture.\n');
  await fs.mkdir(path.join(root,'components/ui'),{recursive:true});
  await fs.writeFile(path.join(root,'components/ui/button.tsx'),'export const Button = "baseline";\n');
  git('add','.');git('-c','user.name=Catalog test','-c','user.email=catalog-test@example.invalid','commit','-m','fixture');
  const manifest={schemaVersion:1,candidateId:'a123456789abcdef',sourceFingerprint:await sourceFingerprint(root),source:{head:git('rev-parse','HEAD'),branch:'main',dirty:[]},families,adapters:['app/_components/CenterControls.tsx','app/studio/_components/CodevalancheStudioPanelToggleButton.tsx']};
  await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(manifest));
  await fs.writeFile(path.join(output,'index.html'),'<!doctype html><title>Actual catalog endpoint</title>');
  await fs.writeFile(path.join(output,'catalog.css'),'body{color:black}');
  await fs.writeFile(path.join(output,'source-inventory.json'),JSON.stringify({schemaVersion:1,root}));
  const descriptorPath=path.join(root,'scratchpad/ui-library/desktop.json');
  const start=async(options:Record<string,unknown>={})=>{
    const running=await serveCatalog({root,output,session:true,...options});
    t.after(()=>running.server.listening?new Promise<void>((resolve,reject)=>running.server.close(error=>error?reject(error):resolve())):Promise.resolve());
    return running;
  };
  return {root,output,git,manifest,descriptorPath,start};
}

test('approved Company origin reaches the same finite read-only catalog with explicit frame permission',async t=>{
  const {start}=await fixture(t);
  const running=await start({frameOrigins:[companyOrigin,'https://localhost:43128']});
  const response=await fetch(running.url);
  assert.equal(response.status,200);
  assert.equal(await response.text(),'<!doctype html><title>Actual catalog endpoint</title>');
  assert.match(response.headers.get('content-security-policy')!,/frame-ancestors 'self' http:\/\/127\.0\.0\.1:43127 https:\/\/localhost:43128(?:;|$)/);
  assert.equal((await fetch(running.url+'api/review',{method:'POST',body:'{}'})).status,405);
  assert.equal((await fetch(running.url+'scratchpad/ui-library/desktop.json')).status,404);
});

test('default standalone server keeps self-only framing and session false does not publish discovery',async t=>{
  const {descriptorPath,output,start}=await fixture(t);
  const running=await start({session:false});
  const response=await fetch(running.url);
  assert.match(response.headers.get('content-security-policy')!,/frame-ancestors 'self'(?:;|$)/);
  assert.equal(await fs.access(descriptorPath).then(()=>true,()=>false),false);
  assert.equal(await fs.access(path.join(output,'session.json')).then(()=>true,()=>false),false);
});

test('published discovery binds actual runtime URL candidate HEAD and root without Company dependencies',async t=>{
  const {root,manifest,descriptorPath,start}=await fixture(t);
  const running=await start({frameOrigins:[companyOrigin]});
  const descriptor=JSON.parse(await fs.readFile(descriptorPath,'utf8'));
  assert.equal(descriptor.owner,'codevalanche');assert.equal(descriptor.platform,'desktop');
  assert.equal(descriptor.sourceRoot,await fs.realpath(root));
  assert.equal(descriptor.url,running.url);
  assert.deepEqual(await discover({root,origin:companyOrigin}),{schemaVersion:1,owner:'codevalanche',platform:'desktop',available:true,url:running.url,candidateId:'a123456789abcdef',source:manifest.source,families});
});

test('discovery reports missing offline and exact-origin denial without exposing an embed URL',async t=>{
  const {root,start}=await fixture(t);
  assert.equal((await discover({root,origin:companyOrigin})).reason,'missing');
  const running=await start();
  const denied=await discover({root,origin:companyOrigin});
  assert.equal(denied.available,false);assert.equal(denied.reason,'embed-not-allowed');assert.equal(denied.url,undefined);
  await new Promise<void>((resolve,reject)=>running.server.close(error=>error?reject(error):resolve()));
  const offline=await discover({root,origin:running.url.slice(0,-1)});
  assert.equal(offline.reason,'offline');assert.equal(offline.url,undefined);
});

test('discovery rejects stale HEAD and changed running candidate',async t=>{
  const {root,output,manifest,git,start}=await fixture(t);
  await start({frameOrigins:[companyOrigin]});
  await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify({...manifest,candidateId:'b123456789abcdef'}));
  assert.equal((await discover({root,origin:companyOrigin})).reason,'stale');
  await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(manifest));
  await fs.writeFile(path.join(root,'README.md'),'New checkout source.\n');git('add','README.md');git('-c','user.name=Catalog test','-c','user.email=catalog-test@example.invalid','commit','-m','new source');
  assert.equal((await discover({root,origin:companyOrigin})).reason,'stale');
});

test('discovery uses common main descriptor but refuses another worktree source identity',async t=>{
  const {root,git,descriptorPath,start}=await fixture(t);
  await start({frameOrigins:[companyOrigin]});
  const worktree=path.join(path.dirname(root),'other-checkout');git('worktree','add','--detach',worktree);
  assert.equal((await discover({root:worktree,origin:companyOrigin})).reason,'mismatched-root');
  const descriptor=JSON.parse(await fs.readFile(descriptorPath,'utf8'));
  descriptor.sourceRoot=worktree;await fs.writeFile(descriptorPath,JSON.stringify(descriptor));
  assert.equal((await discover({root,origin:companyOrigin})).reason,'mismatched-root');
});

test('untrusted remote credentials path query and redirects never become discovered runtime URLs',async t=>{
  const {root,descriptorPath,start}=await fixture(t);
  await start({frameOrigins:[companyOrigin]});
  const descriptor=JSON.parse(await fs.readFile(descriptorPath,'utf8'));
  for(const url of ['https://example.invalid/','http://user:secret@127.0.0.1:43127/','http://127.0.0.1:43127/other','http://127.0.0.1:43127/?remote=true']) {
    await fs.writeFile(descriptorPath,JSON.stringify({...descriptor,url}));
    const result=await discover({root,origin:companyOrigin});assert.equal(result.reason,'invalid');assert.equal(result.url,undefined);
  }
  const redirect=http.createServer((_req,res)=>{res.writeHead(302,{location:'https://example.invalid/'});res.end()});
  await new Promise<void>(resolve=>redirect.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>redirect.close(()=>resolve())));
  const port=(redirect.address() as {port:number}).port;
  await fs.writeFile(descriptorPath,JSON.stringify({...descriptor,url:`http://127.0.0.1:${port}/`}));
  assert.equal((await discover({root,origin:companyOrigin})).available,false);
});

test('frame origins must be exact loopback HTTP(S) origins before a catalog starts',async t=>{
  const {start}=await fixture(t);
  for(const origin of ['*','http://example.invalid','http://user:secret@localhost:43127','http://127.0.0.1:43127/','http://127.0.0.1:43127/path','http://127.0.0.1:43127?x=y','null']) {
    await assert.rejects(start({frameOrigins:[origin]}),/exact.*loopback.*origin/i);
  }
});

test('catalog CLI collects repeated exact frame origins and rejects a missing value',async()=>{
  const serverModule=await import('../../tools/design-review/catalog-server.mjs');
  assert.equal(typeof serverModule.catalogFrameOriginsFromArgs,'function','The catalog CLI must validate its repeated origin flags');
  assert.deepEqual(serverModule.catalogFrameOriginsFromArgs(['--catalog','--frame-origin',companyOrigin,'--output','artifact','--frame-origin','https://localhost:43128']),[companyOrigin,'https://localhost:43128']);
  assert.deepEqual(serverModule.catalogFrameOriginsFromArgs(['--catalog']),[]);
  assert.throws(()=>serverModule.catalogFrameOriginsFromArgs(['--catalog','--frame-origin']),/exact.*loopback.*origin/i);
  assert.throws(()=>serverModule.catalogFrameOriginsFromArgs(['--catalog','--frame-origin','--port','1234']),/exact.*loopback.*origin/i);
});

test('catalog cannot publish another root inventory or an old HEAD',async t=>{
  const {root,output,manifest,start}=await fixture(t);
  await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify({...manifest,source:{...manifest.source,head:'f'.repeat(40)}}));
  await assert.rejects(start(),/stale|another product checkout/i);
  await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(manifest));
  await fs.writeFile(path.join(output,'source-inventory.json'),JSON.stringify({schemaVersion:1,root:path.dirname(root)}));
  await assert.rejects(start(),/stale|another product checkout/i);
  assert.equal(await fs.access(path.join(root,'scratchpad/ui-library/desktop.json')).then(()=>true,()=>false),false);
});

test('uncommitted actual source edits revoke discovery before HEAD changes',async t=>{
  const {root,start}=await fixture(t);
  await start({frameOrigins:[companyOrigin]});
  assert.equal((await discover({root,origin:companyOrigin})).available,true);
  await fs.writeFile(path.join(root,'components/ui/button.tsx'),'export const Button = "first edit";\n');
  const result=await discover({root,origin:companyOrigin});
  assert.equal(result.reason,'stale');assert.equal(result.url,undefined);
});

test('editing an already dirty source path again revokes its compiled catalog',async t=>{
  const {root,output,manifest,git,start}=await fixture(t);
  await fs.writeFile(path.join(root,'components/ui/button.tsx'),'export const Button = "first edit";\n');
  manifest.source.dirty=[' M components/ui/button.tsx'];
  manifest.sourceFingerprint=await sourceFingerprint(root);
  await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(manifest));
  await start({frameOrigins:[companyOrigin]});
  assert.equal((await discover({root,origin:companyOrigin})).available,true);
  const previousStatus=git('status','--short','--','components/ui/button.tsx');
  await fs.writeFile(path.join(root,'components/ui/button.tsx'),'export const Button = "second edit";\n');
  assert.equal(git('status','--short','--','components/ui/button.tsx'),previousStatus,'The status path itself has not changed');
  assert.equal((await discover({root,origin:companyOrigin})).reason,'stale');
});

test('source freshness ignores documentation but includes newly added UI source contents',async t=>{
  const {root,output,manifest,start}=await fixture(t);
  await start({frameOrigins:[companyOrigin]});
  await fs.writeFile(path.join(root,'components/ui/README.md'),'Documentation change only.\n');
  assert.equal((await discover({root,origin:companyOrigin})).available,true);
  const added=path.join(root,'components/ui/new-control.tsx');
  await fs.writeFile(added,'export const NewControl = "first source";\n');
  assert.equal((await discover({root,origin:companyOrigin})).reason,'stale');
  manifest.sourceFingerprint=await sourceFingerprint(root);
  await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(manifest));
  await start({frameOrigins:[companyOrigin]});
  assert.equal((await discover({root,origin:companyOrigin})).available,true);
  await fs.writeFile(added,'export const NewControl = "second source";\n');
  assert.equal((await discover({root,origin:companyOrigin})).reason,'stale');
});

test('a selected product directory junction resolves to the same root binding',async t=>{
  const {root,start}=await fixture(t);
  const running=await start({frameOrigins:[companyOrigin]});
  const junction=path.join(path.dirname(root),'product-junction');
  await fs.symlink(root,junction,'junction');
  const result=await discover({root:junction,origin:companyOrigin});
  assert.equal(result.available,true);assert.equal(result.url,running.url);
});

test('clean commits change the build fingerprint so a HEAD move during compilation cannot pass its guard',async t=>{
  const {root,git}=await fixture(t);
  const before=await sourceFingerprint(root);
  await fs.writeFile(path.join(root,'components/ui/button.tsx'),'export const Button = "new committed source";\n');
  git('add','components/ui/button.tsx');git('-c','user.name=Catalog test','-c','user.email=catalog-test@example.invalid','commit','-m','changed source');
  assert.equal(git('diff','HEAD','--','components/ui/button.tsx'),'','The new source has no working diff');
  assert.notEqual(await sourceFingerprint(root),before);
});

test('discovery rejects a combined HTTP CSP header whose second policy denies embedding',async t=>{
  const {root,manifest,descriptorPath,start}=await fixture(t);
  await start({frameOrigins:[companyOrigin]});
  assert.equal((await discover({root,origin:companyOrigin})).available,true,'The canonical single policy permits the exact approved origin');
  const descriptor=JSON.parse(await fs.readFile(descriptorPath,'utf8'));
  const combinedPolicy=`default-src 'self'; frame-ancestors 'self' ${companyOrigin}; object-src 'none', frame-ancestors 'none'`;
  const endpoint=http.createServer((req,res)=>{
    if(req.url==='/discovery.json'||req.url==='/manifest.json') {
      res.writeHead(200,{'content-type':'application/json'});
      return res.end(JSON.stringify(req.url==='/discovery.json'?descriptor:manifest));
    }
    res.writeHead(200,{'content-type':'text/html','content-security-policy':combinedPolicy});
    res.end('<!doctype html><title>Combined policy counterexample</title>');
  });
  await new Promise<void>(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>endpoint.close(()=>resolve())));
  descriptor.url=`http://127.0.0.1:${(endpoint.address() as {port:number}).port}/`;
  await fs.writeFile(descriptorPath,JSON.stringify(descriptor));
  const response=await fetch(descriptor.url);
  assert.equal(response.headers.get('content-security-policy'),combinedPolicy,'The reader encounters a real combined policy HTTP header');
  await response.body?.cancel();
  const result=await discover({root,origin:companyOrigin});
  assert.equal(result.available,false);assert.equal(result.reason,'embed-not-allowed');assert.equal(result.url,undefined);
});
