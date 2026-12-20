import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import {catalogDefaultOutput,catalogOutputDirectory,catalogRepo} from './catalog-build.mjs';
import {catalogFrameOrigin,catalogRootIdentity,catalogSourceFingerprint} from './catalog-discovery.mjs';
import {CatalogPublicationError,catalogPublicationIdentity,readCatalogPublication} from './catalog-artifact-publication.mjs';

export function catalogFrameOriginsFromArgs(args) {
  const origins=[];
  for(let index=0;index<args.length;index++)if(args[index]==='--frame-origin')origins.push(catalogFrameOrigin(args[++index]));
  return origins;
}

export async function serveCatalog({output=catalogDefaultOutput,port=0,session=true,root=catalogRepo,frameOrigins=[]}={}) {
  output=catalogOutputDirectory(output);
  frameOrigins=[...new Set(frameOrigins.map(catalogFrameOrigin))];
  const identity=await catalogRootIdentity(root);
  // A finite read-only file map. The historical review/approval store is never
  // mounted, written or imported by this server.
  const files=new Map([['/',['index.html','text/html; charset=utf-8']],['/catalog.css',['catalog.css','text/css; charset=utf-8']],['/manifest.json',['manifest.json','application/json; charset=utf-8']],['/source-inventory.json',['source-inventory.json','application/json; charset=utf-8']]]);
  // One complete, digest-checked snapshot of the publication (M-FE W03): a mixed,
  // truncated or modified set refuses the cold start like a stale source does.
  let initial;
  try{initial=await readCatalogPublication(output)}
  catch(error){
    if(error instanceof CatalogPublicationError)throw new Error('Catalog publication is incomplete or mixed ('+error.code+'); rebuild it here.');
    throw error;
  }
  const manifest=initial.manifest;
  let inventory;
  try{inventory=JSON.parse(initial.files.get('source-inventory.json').toString('utf8'))}
  catch{throw new Error('Catalog publication is incomplete or mixed (truncated); rebuild it here.')}
  if(manifest?.schemaVersion!==1||!manifest.candidateId?.match(/^[a-f0-9]{16}$/)||manifest.source?.head!==identity.head||manifest.sourceFingerprint!==await catalogSourceFingerprint(identity.sourceRoot)||typeof inventory?.root!=='string'||await fs.realpath(inventory.root)!==identity.sourceRoot)throw new Error('Catalog source is stale or belongs to another product checkout; rebuild it here.');
  const declared=catalogPublicationIdentity(manifest);
  // Every request reads one snapshot and serves from it alone. A page or style
  // is served only for the candidate this session declared; a session that
  // started on a digest-checked publication never accepts an unchecked one.
  const snapshotFor=async()=>{
    const snapshot=await readCatalogPublication(output);
    if(initial.verified&&!snapshot.verified)throw new CatalogPublicationError('modified','Catalog publication lost its artifact digests.');
    return snapshot;
  };
  let descriptor;
  const csp="default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; font-src 'self'; base-uri 'none'; frame-ancestors 'self'"+(frameOrigins.length?' '+frameOrigins.join(' '):'');
  const server=http.createServer(async(req,res)=>{
    const reject=(status,message)=>{res.writeHead(status,{'content-type':'text/plain; charset=utf-8'});res.end(message)};
    const host=`127.0.0.1:${server.address().port}`;
    if(req.headers.host!==host)return reject(403,'Host local invalid.');
    if(req.method!=='GET')return reject(405,'Catalogul este numai pentru citire.');
    const url=new URL(req.url,`http://${host}`);
    const file=files.get(url.pathname);
    if(url.pathname==='/discovery.json') {
      res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','content-security-policy':csp});
      return res.end(JSON.stringify(descriptor));
    }
    if(!file)return reject(404,'Resursă inexistentă.');
    let snapshot;
    try{snapshot=await snapshotFor()}
    catch(error){
      if(error?.code==='missing')return reject(500,'Catalogul trebuie recompilat.');
      if(error instanceof CatalogPublicationError)return reject(409,'Catalogul publicat nu este un set coerent; recompilează-l.');
      return reject(500,'Resursa nu a putut fi citită.');
    }
    // The manifest says which candidate is published now, so a reader can tell
    // this session is stale; the bytes of another candidate are never served.
    if(file[0]!=='manifest.json'&&catalogPublicationIdentity(snapshot.manifest)!==declared)return reject(409,'Catalogul publicat aparține altui candidat; repornește catalogul.');
    res.writeHead(200,{'content-type':file[1],'cache-control':'no-store','content-security-policy':csp});
    res.end(snapshot.files.get(file[0]));
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve)});
  const info={pid:process.pid,port:server.address().port,url:`http://127.0.0.1:${server.address().port}/`,output,startedAt:new Date().toISOString()};
  descriptor={schemaVersion:1,owner:'codevalanche',platform:'desktop',sourceRoot:identity.sourceRoot,gitCommonDirectory:identity.gitCommonDirectory,url:info.url,candidateId:manifest.candidateId,sourceFingerprint:manifest.sourceFingerprint,source:manifest.source,families:manifest.families,frameOrigins,startedAt:info.startedAt};
  if(session)try{
    await fs.writeFile(path.join(output,'session.json'),JSON.stringify(info,null,2)+'\n');
    await fs.mkdir(path.dirname(identity.discoveryPath),{recursive:true});
    const temporary=identity.discoveryPath+'.'+process.pid+'.tmp';
    await fs.writeFile(temporary,JSON.stringify(descriptor,null,2)+'\n');
    await fs.rename(temporary,identity.discoveryPath);
  }catch(error){await new Promise(resolve=>server.close(resolve));throw error}
  return {server,...info};
}
