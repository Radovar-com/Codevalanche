import crypto from "node:crypto"
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs"
import { writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { parseHarnessSignedJson, trimHarnessSignatureText } from "../../lib/desktop/codevalancheHarnessSignedJson.ts"
import { narrowCodevalancheHarnessManifestTrustedKeyPems } from "../../lib/desktop/codevalancheDesktopTrustAnchors.ts"
import { createCodevalancheOutboundFetch } from "../../lib/runtime/codevalancheOutboundHttpClient.ts"
import {
 acceptCodevalancheHarnessManifest, normalizeCodevalancheHarnessManifestBytes, parseCodevalancheHarnessManifest, parseCodevalancheHarnessManifestTrustedKeys, verifyCodevalancheHarnessManifestSignatureWithTrustedKeys,
 CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES, CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_MAX_BYTES, CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES, CODEVALANCHE_HARNESS_MANIFEST_URL, HARNESS_MANIFEST_MIN_REVISION,
 type CodevalancheHarnessManifest, type CodevalancheHarnessManifestEnvelope, type CodevalancheHarnessManifestResult,
} from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"

export const CODEVALANCHE_HARNESS_MANIFEST_HIGH_WATER_SCHEMA="codevalanche.harness-manifest.high-water@1"
// JSON string escaping can expand each manifest byte to six bytes.
const CODEVALANCHE_HARNESS_MANIFEST_HIGH_WATER_MAX_BYTES=6*CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES+CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES+512

export type CodevalancheHarnessManifestState = {
 status:"missing"|"accepted"|"expired"|"unavailable"; canActivate:boolean; manifest?:CodevalancheHarnessManifest
 envelope?:CodevalancheHarnessManifestEnvelope; eligibility?:CodevalancheHarnessManifestResult["eligibility"]
 ignoredPackages?:string[]; errorCode:string|null
}
type StoreOwner={lastFetch:number|null;lastInventory:number|null;inFlight:Promise<CodevalancheHarnessManifestState>|null;lastAccepted:CodevalancheHarnessManifestEnvelope|null}
const ownersKey=Symbol.for("codevalanche.harness-manifest.store.v1")
const globalOwners=globalThis as typeof globalThis & {[ownersKey]?:Map<string,StoreOwner>}
const allowedHosts=new Set(["github.com","objects.githubusercontent.com","release-assets.githubusercontent.com"])
const ttl=15*60*1000,inventoryTtl=6*60*60*1000
const refusal=(code:string)=>new Error(code)

function entryExists(file:string):boolean {
 try {lstatSync(/*turbopackIgnore: true*/ file);return true}
 catch(error) {if((error as NodeJS.ErrnoException).code==="ENOENT")return false;throw error}
}

function readRegularBounded(file:string,max:number):string {
 const stat=lstatSync(/*turbopackIgnore: true*/ file)
 if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>max) throw refusal("harness_manifest_file_invalid")
 if(path.resolve(realpathSync(/*turbopackIgnore: true*/ file))!==path.resolve(file)) throw refusal("harness_manifest_file_invalid")
 const fd=openSync(/*turbopackIgnore: true*/ file,"r")
 try {
  const opened=fstatSync(fd)
  if(!opened.isFile()||opened.nlink!==1||opened.size>max||opened.dev!==stat.dev||opened.ino!==stat.ino) throw refusal("harness_manifest_file_invalid")
  const bytes=Buffer.alloc(max+1);let size=0
  while(size<bytes.length){const count=readSync(fd,bytes,size,bytes.length-size,null);if(!count)break;size+=count}
  if(size>max) throw refusal("harness_manifest_too_large")
  const finished=fstatSync(fd)
  if(finished.dev!==opened.dev||finished.ino!==opened.ino||finished.nlink!==1||finished.size!==opened.size||finished.size!==size) throw refusal("harness_manifest_file_invalid")
  return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,size))
 } finally {closeSync(fd)}
}

/**
 * GitHub answers every release download with a 302. The outbound door owns redirect policy:
 * `artifact_download` follows at most five https hops, re-authorizing and re-pinning DNS on each,
 * and refuses "manual" outright rather than handing the 302 back, so asking it for "manual" left
 * every installed build unable to read a published list (robot run 38075203336, 10 Oct 2026;
 * the update feed met the same door as F-8). The loop below still vets any redirect a fetch
 * implementation does return, and the pair is accepted only under a trusted signature.
 */
async function fetchCodevalancheHarnessReleaseAssetBounded(url:string,max:number,fetchImpl:(url:string,init?:RequestInit)=>Promise<Response>,signal:AbortSignal):Promise<string> {
 let target=new URL(url)
 for(let redirects=0;redirects<=5;redirects++) {
  if(target.protocol!=="https:"||!allowedHosts.has(target.hostname)||target.username||target.password||target.port) throw refusal("harness_manifest_redirect_refused")
  const response=await fetchImpl(target.href,{method:"GET",redirect:"follow",credentials:"omit",signal,headers:{Accept:"application/octet-stream"}})
  if([301,302,303,307,308].includes(response.status)) {
   await response.body?.cancel()
   const location=response.headers.get("location")
   if(!location) throw refusal("harness_manifest_redirect_refused")
   target=new URL(location,target);continue
  }
  if(!response.ok||!response.body) throw refusal("harness_manifest_download_failed")
  const length=response.headers.get("content-length")
  if(length&&Number(length)>max) {await response.body.cancel();throw refusal("harness_manifest_too_large")}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0
  try {
   while(true) {const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.length;if(size>max){await reader.cancel();throw refusal("harness_manifest_too_large")}chunks.push(chunk.value)}
   return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks,size))
  } finally {reader.releaseLock()}
 }
 throw refusal("harness_manifest_redirect_refused")
}

export function createCodevalancheHarnessManifestStore(options:{stateRoot:string;appVersion:string;resourcesPath?:string;now?:()=>number;minRevision?:number},deps:{publicKeyPem?:string;trustedKeyPems?:readonly string[];fetchImpl?:(url:string,init?:RequestInit)=>Promise<Response>}={}) {
 const stateRoot=path.resolve(options.stateRoot),root=path.join(stateRoot,"harness-manifest")
 const paths={manifest:path.join(root,"accepted.json"),signature:path.join(root,"accepted.sig"),highWater:path.join(root,"high-water.json")}
 // Two precise shapes only: Turbopack turns path.join(process.cwd(),"desktop") into a
 // directory glob over desktop/** (cargo targets included) that exhausted the build
 // machine on 9 Oct 2026; see next.config.mjs outputFileTracingExcludes.
 const keyFile=options.resourcesPath
  ? path.join(/*turbopackIgnore: true*/ options.resourcesPath,"runtime-packs","codevalanche-harness-manifest-trusted-keys.json")
  : path.join(process.cwd(),"desktop","runtime-packs","codevalanche-harness-manifest-trusted-keys.json")
 // Every read below re-verifies the persisted high-water record against this
 // list; see the rotation rule beside parseCodevalancheHarnessManifestTrustedKeys.
 // CV-020: the file can only NARROW the compiled anchors, never add to them.
 const trustedKeyPems=deps.trustedKeyPems??(deps.publicKeyPem!==undefined?[deps.publicKeyPem]
  :narrowCodevalancheHarnessManifestTrustedKeyPems(parseCodevalancheHarnessManifestTrustedKeys(readRegularBounded(keyFile,CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_MAX_BYTES)).map(key=>key.publicKeyPem)))
 const identity=`${stateRoot}\n${crypto.createHash("sha256").update(JSON.stringify(trustedKeyPems)).digest("hex")}`
 const owners=globalOwners[ownersKey]??=new Map<string,StoreOwner>()
 let owner=owners.get(identity)
 if(!owner){owner={lastFetch:null,lastInventory:null,inFlight:null,lastAccepted:null};owners.set(identity,owner)}
 const shared=owner,now=options.now??Date.now
 const minRevision=Math.max(HARNESS_MANIFEST_MIN_REVISION,options.minRevision??HARNESS_MANIFEST_MIN_REVISION)
 const acceptanceOptions=()=>({now:now(),appVersion:options.appVersion,minRevision,trustedKeyPems})
 function state(envelope:CodevalancheHarnessManifestEnvelope,errorCode:string|null=null):CodevalancheHarnessManifestState {
  if(!verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(envelope.bytes,envelope.signature,trustedKeyPems)) return {status:"unavailable",canActivate:false,errorCode:"harness_manifest_signature_invalid"}
  const parsed=parseCodevalancheHarnessManifest(envelope.bytes)
  if(!parsed.ok||!parsed.manifest||parsed.manifest.revision<minRevision) return {status:"unavailable",canActivate:false,errorCode:parsed.code??"harness_manifest_revision_rollback"}
  const accepted=acceptCodevalancheHarnessManifest(null,envelope,acceptanceOptions())
  if(!accepted.ok&&accepted.code!=="harness_manifest_expired") return {status:"unavailable",canActivate:false,errorCode:accepted.code}
  return {status:accepted.ok?"accepted":"expired",canActivate:accepted.ok,manifest:parsed.manifest,envelope,eligibility:accepted.eligibility,ignoredPackages:parsed.ignoredPackages,errorCode}
 }
 function unavailable(envelope:CodevalancheHarnessManifestEnvelope|null,code:string):CodevalancheHarnessManifestState {
  return {...(envelope?state(envelope):{}),status:"unavailable",canActivate:false,errorCode:code}
 }
 function ensureRoot() {
  mkdirSync(/*turbopackIgnore: true*/ root,{recursive:true})
  if(lstatSync(/*turbopackIgnore: true*/ root).isSymbolicLink()||path.resolve(realpathSync(/*turbopackIgnore: true*/ root))!==root) throw refusal("harness_manifest_file_invalid")
 }
 function writeAtomic(file:string,content:string) {
  ensureRoot()
  writeFileAtomicDurableSync(/*turbopackIgnore: true*/ file,content)
 }
 function readHighWater():CodevalancheHarnessManifestEnvelope {
  try {
   const value:unknown=parseHarnessSignedJson(readRegularBounded(paths.highWater,CODEVALANCHE_HARNESS_MANIFEST_HIGH_WATER_MAX_BYTES))
   if(!value||typeof value!=="object"||Array.isArray(value)) throw refusal("harness_manifest_high_water_invalid")
   const record=value as Record<string,unknown>
   if(Object.keys(record).length!==3||Object.keys(record).some(key=>!["schema","bytes","signature"].includes(key))||record.schema!==CODEVALANCHE_HARNESS_MANIFEST_HIGH_WATER_SCHEMA||typeof record.bytes!=="string"||typeof record.signature!=="string"||record.signature!==record.signature.trim()||Buffer.byteLength(record.signature)>CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES) throw refusal("harness_manifest_high_water_invalid")
   const envelope={bytes:record.bytes,signature:record.signature}
   if(!verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(envelope.bytes,envelope.signature,trustedKeyPems)) throw refusal("harness_manifest_high_water_invalid")
   const parsed=parseCodevalancheHarnessManifest(envelope.bytes)
   if(!parsed.ok||!parsed.manifest) throw refusal("harness_manifest_high_water_invalid")
   return envelope
  } catch {throw refusal("harness_manifest_high_water_invalid")}
 }
 const sameEnvelope=(a:CodevalancheHarnessManifestEnvelope,b:CodevalancheHarnessManifestEnvelope)=>normalizeCodevalancheHarnessManifestBytes(a.bytes)===normalizeCodevalancheHarnessManifestBytes(b.bytes)&&a.signature===b.signature
 function persistHighWater(envelope:CodevalancheHarnessManifestEnvelope) {
  writeAtomic(paths.highWater,JSON.stringify({schema:CODEVALANCHE_HARNESS_MANIFEST_HIGH_WATER_SCHEMA,bytes:envelope.bytes,signature:envelope.signature})+"\n")
  if(!sameEnvelope(readHighWater(),envelope)) throw refusal("harness_manifest_high_water_invalid")
 }
 function readAliases():CodevalancheHarnessManifestEnvelope {
  return {bytes:readRegularBounded(paths.manifest,CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES),signature:trimHarnessSignatureText(readRegularBounded(paths.signature,CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES))}
 }
 /** Missing or torn aliases are not equal: a verified durable floor repairs them. */
 function aliasesMatch(envelope:CodevalancheHarnessManifestEnvelope) {
  try {return sameEnvelope(readAliases(),envelope)} catch {return false}
 }
 function repairAliases(envelope:CodevalancheHarnessManifestEnvelope) {
  if(aliasesMatch(envelope))return
  writeAtomic(paths.manifest,envelope.bytes)
  writeAtomic(paths.signature,`${envelope.signature}\n`)
  const observed=readAliases()
  if(!sameEnvelope(observed,envelope)||!verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(observed.bytes,observed.signature,trustedKeyPems)) throw refusal("harness_manifest_file_invalid")
 }
 function read():CodevalancheHarnessManifestState {
  let envelope:CodevalancheHarnessManifestEnvelope
  let hasHighWater:boolean
  try {
   if(entryExists(root)) {
    const directory=lstatSync(/*turbopackIgnore: true*/ root)
    if(!directory.isDirectory()||directory.isSymbolicLink()||path.resolve(realpathSync(/*turbopackIgnore: true*/ root))!==root) throw refusal("harness_manifest_high_water_invalid")
   }
   hasHighWater=entryExists(paths.highWater)
  } catch {return unavailable(shared.lastAccepted,"harness_manifest_high_water_invalid")}
  if(hasHighWater) {
   try {envelope=readHighWater()} catch {return unavailable(shared.lastAccepted,"harness_manifest_high_water_invalid")}
  } else {
   try {
    if(!entryExists(paths.manifest)&&!entryExists(paths.signature)) return shared.lastAccepted?unavailable(shared.lastAccepted,"harness_manifest_file_invalid"):{status:"missing",canActivate:false,errorCode:null}
    envelope=readAliases()
    const legacy=state(envelope)
    if(legacy.status!=="accepted"&&legacy.status!=="expired") return legacy
    persistHighWater(envelope)
   } catch {return unavailable(shared.lastAccepted,"harness_manifest_file_invalid")}
  }
  const prior=shared.lastAccepted&&parseCodevalancheHarnessManifest(shared.lastAccepted.bytes).manifest
  const current=parseCodevalancheHarnessManifest(envelope.bytes).manifest!
  if(prior&&(current.revision<prior.revision||current.revision===prior.revision&&normalizeCodevalancheHarnessManifestBytes(envelope.bytes)!==normalizeCodevalancheHarnessManifestBytes(shared.lastAccepted!.bytes))) return unavailable(shared.lastAccepted,current.revision<prior.revision?"harness_manifest_revision_rollback":"harness_manifest_revision_conflict")
  shared.lastAccepted=envelope
  try {repairAliases(envelope);if(!sameEnvelope(readHighWater(),envelope))throw refusal("harness_manifest_high_water_invalid")} catch(error) {return unavailable(envelope,error instanceof Error&&error.message==="harness_manifest_high_water_invalid"?error.message:"harness_manifest_file_invalid")}
  return state(envelope)
 }
 function persist(envelope:CodevalancheHarnessManifestEnvelope) {
  persistHighWater(envelope)
  shared.lastAccepted=envelope
  repairAliases(envelope)
  if(!sameEnvelope(readHighWater(),envelope)) throw refusal("harness_manifest_high_water_invalid")
 }
 async function refresh(input:{fresh?:boolean;reason?:"settings"|"inventory"}={}):Promise<CodevalancheHarnessManifestState> {
  if(shared.inFlight){const pending=await shared.inFlight;return {...read(),errorCode:pending.errorCode}}
  const stamp=now(),last=input.reason==="inventory"?shared.lastInventory:shared.lastFetch,budget=input.reason==="inventory"?inventoryTtl:ttl
  if(!input.fresh&&last!==null&&stamp-last<budget)return read()
  shared.lastFetch=stamp;if(input.reason==="inventory")shared.lastInventory=stamp
  const operation=(async()=>{
   const previous=read()
   if(previous.errorCode==="harness_manifest_high_water_invalid") return previous
   const outbound=deps.fetchImpl?null:createCodevalancheOutboundFetch("artifact_download")
   const fetchImpl=deps.fetchImpl??((url:string,init?:RequestInit)=>outbound!(url,{method:"GET",redirect:"follow",...(init?.headers?{headers:init.headers}:{}),...(init?.signal?{signal:init.signal}:{})}))
   try {
    const signal=AbortSignal.timeout(15_000)
    const bytes=await fetchCodevalancheHarnessReleaseAssetBounded(CODEVALANCHE_HARNESS_MANIFEST_URL,CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES,fetchImpl,signal)
    const signature=trimHarnessSignatureText(await fetchCodevalancheHarnessReleaseAssetBounded(`${CODEVALANCHE_HARNESS_MANIFEST_URL}.sig`,CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES,fetchImpl,signal))
    const envelope={bytes,signature},result=acceptCodevalancheHarnessManifest(shared.lastAccepted??previous.envelope??null,envelope,acceptanceOptions())
    if(!result.ok)return {...previous,errorCode:result.code}
    persist(envelope);return read()
   } catch(error) {const code=error instanceof Error&&/^harness_manifest_[a-z_]+$/u.test(error.message)?error.message:"harness_manifest_download_failed";return {...read(),errorCode:code}}
  })()
  shared.inFlight=operation
  try{return await operation}finally{if(shared.inFlight===operation)shared.inFlight=null}
 }
 return {read,refresh,paths}
}
