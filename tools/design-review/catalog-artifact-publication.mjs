import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

// ONE CANDIDATE, ONE SET OF BYTES (M-FE W03).
//
// The default catalog output is shared by every worktree of the checkout, and
// the builder used to overwrite index.html, catalog.css, manifest.json and
// source-inventory.json one after the other while a running server read them
// per request. A second publisher could therefore put its HTML under the first
// session's manifest and CSS. Now:
//
// - The builder writes each artifact once, content-addressed and never
//   overwritten (`artifacts/<sha256>.<ext>`), then commits by renaming
//   manifest.json into place last. The manifest names the full sha256 of every
//   artifact; it never hashes itself, and the HTML embeds the manifest WITHOUT
//   these digests, so no artifact depends on its own digest. The 16-hex
//   candidateId stays what it was (a short label of script+CSS), never a digest
//   of the published files.
// - The server reads one complete snapshot (manifest plus the artifacts it
//   names, each verified against its digest) for every request, and serves a
//   file only when that snapshot is coherent and declares the identity the
//   session started with. A mixed, truncated or modified set is refused.
// - A failed publication leaves the previous manifest and its artifacts in
//   place as data; whether that is still servable is decided by the usual
//   HEAD/fingerprint checks, never by its mere presence.
//
// Manifests written before this contract carry no `artifacts` field. They are
// read from the fixed names under the identity checks alone (`verified:false`).
//
// Concurrent publishers (review C02, 15 Oct 2026). Several worktrees can publish
// into the same output at once, with no lock between them:
// - Pruning never removes an artifact the manifest on disk names at that moment
//   (re-read right before every removal), nor one written or reused in the last
//   `catalogArtifactPruneGraceMs` (a publisher still on its way to its commit),
//   and every publisher re-checks its own artifacts right after its commit. So
//   the manifest that wins always names files that exist.
// - The fixed names are a convenience: replacing them is best effort, retried on
//   the Windows rename races (EPERM/EBUSY/EACCES) and never fatal. The manifest
//   rename is the commit point: retried the same way, and fatal if it fails.
//
// A session serves only the candidate it declared at startup. Once another
// candidate is committed, the session answers 409 for page, style and inventory
// and discovery reports it `stale`; restarting the catalog serves the new one.
// That refusal is the chosen contract: discovery binds availability to the
// manifest on disk, so serving the session's older (still digest-valid) bytes
// would show a page the reader already reports as stale.

export const catalogArtifactFiles=Object.freeze(['index.html','catalog.css','source-inventory.json']);
const extensions={'index.html':'html','catalog.css':'css','source-inventory.json':'json'};
export const catalogArtifactLimits=Object.freeze({manifestBytes:1024*1024,artifactBytes:64*1024*1024});
const digestPattern=/^[a-f0-9]{64}$/;
export const catalogArtifactPruneGraceMs=10*60*1000;
const renameRaceCodes=new Set(['EPERM','EBUSY','EACCES']);

export class CatalogPublicationError extends Error {
  constructor(code,message){super(message);this.name='CatalogPublicationError';this.code=code}
}

export function catalogArtifactDigest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function artifactPath(output,name,digest) {
  return path.join(output,'artifacts',digest+'.'+extensions[name]);
}

// Two publishers renaming onto the same name at once get EPERM/EBUSY on Windows;
// the loser retries with its own complete temporary file.
async function writeReplacing(target,bytes) {
  const temporary=target+'.'+process.pid+'.'+randomUUID().slice(0,8)+'.tmp';
  await fs.writeFile(temporary,bytes);
  for(let attempt=0;;attempt+=1) {
    try{await fs.rename(temporary,target);return}
    catch(error){
      if(!renameRaceCodes.has(error?.code)||attempt>=12){await fs.rm(temporary,{force:true});throw error}
      await new Promise(resolve=>setTimeout(resolve,10+attempt*15+Math.floor(Math.random()*20)));
    }
  }
}

/** Writes the content-addressed artifact, or refreshes the one already there (verifying its bytes). */
async function ensureArtifact(target,bytes,digest) {
  const existing=await fs.lstat(target).then(stats=>stats.isFile()?stats:null,()=>null);
  if(existing) {
    const current=await fs.readFile(target).catch(()=>null);
    if(current&&catalogArtifactDigest(current)===digest) {
      // Reused by this publication: fresh again, so a concurrent prune keeps it.
      const now=new Date();
      await fs.utimes(target,now,now).catch(()=>undefined);
      return;
    }
  }
  await writeReplacing(target,bytes);
}

/**
 * Publishes one candidate. `manifest` is the manifest the HTML embeds; the one
 * written to disk adds the artifact digests. Returns that written manifest.
 * `beforeCommit` runs after every artifact is on disk and before manifest.json
 * is replaced (a test seam for a publication that fails at that exact point).
 */
export async function publishCatalogArtifacts(output,{manifest,files,beforeCommit}) {
  const digests={};
  const bytesByName={};
  for(const name of catalogArtifactFiles) {
    if(typeof files[name]!=='string'&&!Buffer.isBuffer(files[name]))throw new CatalogPublicationError('incomplete','Catalog publication is missing '+name+'.');
    bytesByName[name]=Buffer.isBuffer(files[name])?files[name]:Buffer.from(files[name],'utf8');
    digests[name]=catalogArtifactDigest(bytesByName[name]);
  }
  const published={...manifest,artifacts:{schemaVersion:1,algorithm:'sha256',files:digests}};
  await fs.mkdir(path.join(output,'artifacts'),{recursive:true});
  for(const name of catalogArtifactFiles)await ensureArtifact(artifactPath(output,name,digests[name]),bytesByName[name],digests[name]);
  // The fixed names stay readable for people and older tools; they are not
  // what a session serves when the manifest names digests. Best effort: a
  // rename race on them never stops the publication.
  for(const name of catalogArtifactFiles)await writeReplacing(path.join(output,name),bytesByName[name]).catch(()=>undefined);
  if(beforeCommit)await beforeCommit();
  const previous=await readManifestDigests(output);
  await writeReplacing(path.join(output,'manifest.json'),JSON.stringify(published,null,2)+'\n');
  // Another publisher's prune may have run while this one was on its way here:
  // what this manifest names is put back before anyone reads it as missing.
  for(const name of catalogArtifactFiles)await ensureArtifact(artifactPath(output,name,digests[name]),bytesByName[name],digests[name]);
  await pruneArtifacts(output,new Set([...Object.values(digests),...previous]));
  return published;
}

async function readManifestDigests(output) {
  try{
    const manifest=JSON.parse(await fs.readFile(path.join(output,'manifest.json'),'utf8'));
    return Object.values(manifest?.artifacts?.files??{}).filter(value=>typeof value==='string'&&digestPattern.test(value));
  }catch{return []}
}

// Keeps the new candidate, the one it replaced, whatever the manifest on disk
// names right now, and anything written or reused within the grace period;
// older content-addressed files go.
async function pruneArtifacts(output,keep) {
  const directory=path.join(output,'artifacts');
  let entries=[];
  try{entries=await fs.readdir(directory,{withFileTypes:true})}catch{return}
  for(const entry of entries) {
    const match=/^([a-f0-9]{64})\.(html|css|json)$/.exec(entry.name);
    if(!match||!entry.isFile()||keep.has(match[1]))continue;
    const filePath=path.join(directory,entry.name);
    const stats=await fs.lstat(filePath).catch(()=>null);
    if(!stats||Date.now()-stats.mtimeMs<catalogArtifactPruneGraceMs)continue;
    // A manifest that cannot be read right now (another publisher renaming it)
    // stops the prune: keeping a file is always safe, removing a named one is not.
    const current=await readCommittedDigestsOrNull(output);
    if(current===null)return;
    if(current.includes(match[1]))continue;
    await fs.rm(filePath,{force:true}).catch(()=>undefined);
  }
}

async function readCommittedDigestsOrNull(output) {
  let source;
  try{source=await fs.readFile(path.join(output,'manifest.json'),'utf8')}
  catch(error){return error?.code==='ENOENT'?[]:null}
  try{
    const manifest=JSON.parse(source);
    return Object.values(manifest?.artifacts?.files??{}).filter(value=>typeof value==='string'&&digestPattern.test(value));
  }catch{return null}
}

async function readBounded(filePath,maxBytes,label) {
  let stats;
  try{stats=await fs.lstat(filePath)}
  catch(error){throw new CatalogPublicationError('missing',error.code==='ENOENT'?label+' is missing.':label+' could not be read.')}
  if(stats.isSymbolicLink()||!stats.isFile())throw new CatalogPublicationError('modified',label+' is not a plain file.');
  if(stats.size>maxBytes)throw new CatalogPublicationError('limit',label+' exceeds the finite catalog limit.');
  const bytes=await fs.readFile(filePath);
  if(bytes.length>maxBytes)throw new CatalogPublicationError('limit',label+' exceeds the finite catalog limit.');
  return bytes;
}

/**
 * Reads one complete publication: manifest.json and every artifact it names,
 * each checked against its full digest. Throws CatalogPublicationError when
 * the set is mixed, truncated, modified, missing or over the limits.
 */
export async function readCatalogPublication(output,limits=catalogArtifactLimits) {
  const manifestBytes=await readBounded(path.join(output,'manifest.json'),limits.manifestBytes,'Catalog manifest');
  let manifest;
  try{manifest=JSON.parse(manifestBytes.toString('utf8'))}
  catch{throw new CatalogPublicationError('truncated','Catalog manifest is not complete JSON.')}
  const files=new Map([['manifest.json',manifestBytes]]);
  const declared=manifest?.artifacts;
  if(declared===undefined) {
    for(const name of catalogArtifactFiles)files.set(name,await readBounded(path.join(output,name),limits.artifactBytes,'Catalog '+name));
    return {manifest,files,verified:false};
  }
  if(declared?.schemaVersion!==1||declared.algorithm!=='sha256'||!declared.files||typeof declared.files!=='object'
    ||Object.keys(declared.files).sort().join('\0')!==[...catalogArtifactFiles].sort().join('\0')
    ||!catalogArtifactFiles.every(name=>digestPattern.test(declared.files[name]))) {
    throw new CatalogPublicationError('modified','Catalog manifest does not name one complete artifact set.');
  }
  for(const name of catalogArtifactFiles) {
    const bytes=await readBounded(artifactPath(output,name,declared.files[name]),limits.artifactBytes,'Catalog '+name);
    if(catalogArtifactDigest(bytes)!==declared.files[name])throw new CatalogPublicationError('mixed','Catalog '+name+' does not match the published candidate.');
    files.set(name,bytes);
  }
  return {manifest,files,verified:true};
}

/** The identity a session declares: the fields the discovery reader binds to. */
export function catalogPublicationIdentity(manifest) {
  return JSON.stringify([manifest?.candidateId,manifest?.sourceFingerprint,manifest?.source?.head,manifest?.source?.branch,manifest?.source?.dirty,manifest?.families]);
}
