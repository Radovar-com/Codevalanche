import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';

const git=promisify(execFile);
const base={schemaVersion:1,owner:'codevalanche',platform:'desktop'};
const loopbackHosts=new Set(['127.0.0.1','localhost','[::1]']);
const unavailable=reason=>({...base,available:false,reason});
// globals.css scans these product directories. Include source and styles that
// can affect its generated utilities as well as runtime fixture imports. The
// finite code extensions exclude docs, scratchpad and generated audit output.
const sourceDirectories=['app','components','data','hooks','lib','src'];
const sourceExtensions=['ts','tsx','js','jsx','mjs','cjs','json','css','html','mdx','vue','svelte'];
const fingerprintPaths=[
  ...sourceDirectories.flatMap(directory=>sourceExtensions.map(extension=>`:(glob)${directory}/**/*.${extension}`)),
  'tools/design-review/catalog-fixture.tsx','tools/design-review/catalog.css','tools/design-review/catalog-build.mjs',
  'tools/design-review/catalog-discovery.mjs','tools/design-review/catalog-artifact-publication.mjs','tests/_helpers/codevalancheChromiumComponentBundle.mts',
  'scripts/verify-codevalanche-shared-ui.mjs','scripts/codevalanche-shared-ui-contract.json',
  'package.json','package-lock.json','tsconfig.json','postcss.config.mjs',
];

export async function catalogSourceFingerprint(root) {
  const run=async(...args)=>(await git('git',args,{cwd:root,encoding:'utf8',timeout:3000,maxBuffer:16777216})).stdout;
  const hash=createHash('sha256').update('codevalanche-catalog-source-v1\0');
  hash.update(await run('rev-parse','HEAD')).update('\0');
  hash.update(await run('diff','--binary','--no-ext-diff','--no-textconv','--no-color','--no-renames','--diff-algorithm=myers','--src-prefix=a/','--dst-prefix=b/','HEAD','--',...fingerprintPaths));
  const untracked=(await run('ls-files','--others','--exclude-standard','-z','--',...fingerprintPaths)).split('\0').filter(Boolean).sort();
  for(const relative of untracked)hash.update('\0'+relative+'\0').update(await fs.readFile(path.join(root,relative)));
  return hash.digest('hex');
}

export function catalogFrameOrigin(value) {
  let url;
  try{url=new URL(value)}catch{}
  if(typeof value!=='string'||!url||!['http:','https:'].includes(url.protocol)||!loopbackHosts.has(url.hostname)||url.origin!==value||url.username||url.password) {
    throw new Error('Expected an exact HTTP(S) loopback frame origin without credentials, path or query.');
  }
  return url.origin;
}

export async function catalogRootIdentity(root) {
  const sourceRoot=await fs.realpath(root);
  const run=async(...args)=>(await git('git',args,{cwd:sourceRoot,encoding:'utf8',timeout:3000,maxBuffer:65536})).stdout.trim();
  const top=await fs.realpath(await run('rev-parse','--show-toplevel'));
  if(top!==sourceRoot)throw new Error('Catalog root must be the selected product checkout.');
  const gitCommonDirectory=await fs.realpath(await run('rev-parse','--path-format=absolute','--git-common-dir'));
  // Linked worktrees and directory junctions share the main product checkout's
  // discovery location, but retain their exact canonical source identity.
  if(path.basename(gitCommonDirectory)!=='.git')throw new Error('Catalog discovery requires a product Git checkout.');
  return {sourceRoot,gitCommonDirectory,head:await run('rev-parse','HEAD'),discoveryPath:path.join(path.dirname(gitCommonDirectory),'scratchpad/ui-library/desktop.json')};
}

function catalogUrl(value) {
  const url=new URL(value);
  // The product server binds this literal address, avoiding hostname resolution
  // and redirects when another app reads the runtime pointer.
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.href!==value||url.pathname!=='/'||url.search||url.hash||url.username||url.password)throw new Error('Invalid catalog runtime URL.');
  return url;
}

function validManifest(manifest) {
  return manifest?.schemaVersion===1&&/^[a-f0-9]{16}$/.test(manifest.candidateId)&&/^[a-f0-9]{64}$/.test(manifest.sourceFingerprint)&&/^[a-f0-9]{40,64}$/.test(manifest.source?.head)&&typeof manifest.source?.branch==='string'&&Array.isArray(manifest.source?.dirty)&&manifest.source.dirty.every(value=>typeof value==='string')&&Array.isArray(manifest.families)&&manifest.families.length>0&&manifest.families.every(value=>typeof value==='string'&&value.length<100);
}

function validDescriptor(descriptor) {
  return descriptor?.schemaVersion===1&&descriptor.owner==='codevalanche'&&descriptor.platform==='desktop'&&typeof descriptor.sourceRoot==='string'&&typeof descriptor.gitCommonDirectory==='string'&&validManifest(descriptor)&&Array.isArray(descriptor.frameOrigins)&&descriptor.frameOrigins.every(origin=>{try{return catalogFrameOrigin(origin)===origin}catch{return false}});
}

async function readJsonResponse(url) {
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(1500)});
  if(!response.ok||!response.headers.get('content-type')?.startsWith('application/json'))throw new Error('Catalog endpoint is unavailable.');
  const text=await response.text();
  if(text.length>65536)throw new Error('Catalog metadata exceeds the finite discovery contract.');
  return JSON.parse(text);
}

// The page carries the whole compiled bundle; the bound is finite and generous.
const servedArtifactMaxBytes=64*1024*1024;

async function readCappedBody(response) {
  const declaredLength=Number(response.headers.get('content-length')??0);
  if(declaredLength>servedArtifactMaxBytes){await response.body?.cancel();throw new Error('Catalog artifact exceeds the finite discovery contract.')}
  const bytes=Buffer.from(await response.arrayBuffer());
  if(bytes.length>servedArtifactMaxBytes)throw new Error('Catalog artifact exceeds the finite discovery contract.');
  return bytes;
}

/**
 * The page and stylesheet the session serves are the bytes its manifest names
 * by full sha256 (not the 16-hex candidateId, which is only a label). A server
 * serving another candidate's page or a modified file fails here.
 */
async function servedArtifactsMatch(url,artifacts,documentBytes) {
  const files=artifacts?.files;
  if(artifacts?.schemaVersion!==1||artifacts.algorithm!=='sha256'||!files||typeof files!=='object')return false;
  if(!/^[a-f0-9]{64}$/.test(files['index.html'])||!/^[a-f0-9]{64}$/.test(files['catalog.css'])||!/^[a-f0-9]{64}$/.test(files['source-inventory.json']))return false;
  if(!documentBytes||createHash('sha256').update(documentBytes).digest('hex')!==files['index.html'])return false;
  try{
    const response=await fetch(new URL('/catalog.css',url),{redirect:'error',signal:AbortSignal.timeout(1500)});
    if(!response.ok){await response.body?.cancel();return false}
    return createHash('sha256').update(await readCappedBody(response)).digest('hex')===files['catalog.css'];
  }catch{return false}
}

export async function readCatalogDiscovery({root,origin}) {
  let identity;
  try{identity=await catalogRootIdentity(root)}catch{return unavailable('invalid-root')}
  try{catalogFrameOrigin(origin)}catch{return unavailable('invalid')}
  let descriptor,url;
  try{descriptor=JSON.parse(await fs.readFile(identity.discoveryPath,'utf8'))}
  catch(error){return unavailable(error.code==='ENOENT'?'missing':'invalid')}
  try{
    if(!validDescriptor(descriptor))return unavailable('invalid');
    url=catalogUrl(descriptor.url);
  }catch{return unavailable('invalid')}
  if(descriptor.sourceRoot!==identity.sourceRoot||descriptor.gitCommonDirectory!==identity.gitCommonDirectory)return unavailable('mismatched-root');
  if(descriptor.source.head!==identity.head)return unavailable('stale');
  try{if(descriptor.sourceFingerprint!==await catalogSourceFingerprint(identity.sourceRoot))return unavailable('stale')}
  catch{return unavailable('stale')}
  let runtime,manifest,response,documentBytes=null;
  try{
    [runtime,manifest,response]=await Promise.all([
      readJsonResponse(new URL('/discovery.json',url)),
      readJsonResponse(new URL('/manifest.json',url)),
      fetch(url,{redirect:'error',signal:AbortSignal.timeout(1500)}),
    ]);
    // A digest-checked publication binds the page bytes too (M-FE W03);
    // otherwise only the response headers are needed for embedding authority.
    if(manifest?.artifacts!==undefined&&response.ok)documentBytes=await readCappedBody(response);
    else await response.body?.cancel();
  }catch{return unavailable('offline')}
  if(!validDescriptor(runtime)||runtime.sourceRoot!==identity.sourceRoot||runtime.gitCommonDirectory!==identity.gitCommonDirectory||runtime.url!==descriptor.url)return unavailable('mismatched-root');
  if(manifest?.artifacts!==undefined&&!await servedArtifactsMatch(url,manifest.artifacts,documentBytes))return unavailable('stale');
  if(!validManifest(manifest)||manifest.source.head!==identity.head||runtime.source.head!==identity.head||manifest.candidateId!==descriptor.candidateId||runtime.candidateId!==descriptor.candidateId||manifest.sourceFingerprint!==descriptor.sourceFingerprint||runtime.sourceFingerprint!==descriptor.sourceFingerprint||JSON.stringify(manifest.families)!==JSON.stringify(descriptor.families)||JSON.stringify(manifest.source)!==JSON.stringify(descriptor.source))return unavailable('stale');
  const contentSecurityPolicy=response.headers.get('content-security-policy')??'';
  // Browsers enforce every comma-separated policy. This finite reader accepts
  // only the product server's single policy and fails closed on combined ones.
  if(contentSecurityPolicy.includes(','))return unavailable('embed-not-allowed');
  const frameAncestors=contentSecurityPolicy.split(';').map(directive=>directive.trim().split(/\s+/)).find(directive=>directive[0]==='frame-ancestors')?.slice(1)??[];
  const allowed=origin===url.origin||descriptor.frameOrigins.includes(origin);
  const runtimeAllowed=origin===url.origin||runtime.frameOrigins.includes(origin);
  const policyAllowed=frameAncestors.includes(origin)||(origin===url.origin&&frameAncestors.includes("'self'"));
  if(!response.ok||!response.headers.get('content-type')?.startsWith('text/html')||!allowed||!runtimeAllowed||!policyAllowed)return unavailable('embed-not-allowed');
  return {...base,available:true,url:descriptor.url,candidateId:manifest.candidateId,source:manifest.source,families:manifest.families};
}
