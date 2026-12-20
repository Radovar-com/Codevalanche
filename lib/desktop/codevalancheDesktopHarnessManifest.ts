import crypto from "node:crypto"
import { readCodevalancheDesktopReleaseVersion } from "./updates/codevalancheDesktopUpdateStatus.ts"
import { harnessTextWellFormed, parseHarnessSignedJson, trimHarnessText, trimHarnessSignatureText } from "./codevalancheHarnessSignedJson.ts"
import { CODEVALANCHE_RUNTIME_PACK_FORMAT, readCodevalancheRuntimePackDescriptor } from "../ai/runtimePackDescriptor.ts"
import { listCodevalancheRuntimePackSources, type CodevalancheRuntimePackSource } from "../ai/runtimePackSources.ts"

export const CODEVALANCHE_HARNESS_MANIFEST_SCHEMA = "codevalanche.harness-manifest@1"
export const CODEVALANCHE_HARNESS_MANIFEST_DOMAIN = `${CODEVALANCHE_HARNESS_MANIFEST_SCHEMA}\n`
export const HARNESS_MANIFEST_MIN_REVISION = 1
export const CODEVALANCHE_HARNESS_MANIFEST_URL = "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/harness-manifest/codevalanche-harness-manifest.v1.json"
export const CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES = 1_000_000
export const CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES = 1_000

type CodevalancheHarnessNativePin = { packageName:string; version:string; integrity:string; executableSize:number; executableSha256:string }
export type CodevalancheHarnessNpmPin = { packageName:string; version:string; integrity:string; qualification:string; nativePackage?:CodevalancheHarnessNativePin; minAppVersion?:string }
export type CodevalancheHarnessCodexPack = {
 cliVersion:string; minAppVersion?:string; descriptor:string; descriptorSha256:string; executableSha256:string
 archive:{ sizeBytes:number; sha256:string; sha512:string }
 publisher:{ version:string; npmSignature:string; thumbprintSha256:string }
}
export type CodevalancheHarnessManifest = {
 schema:typeof CODEVALANCHE_HARNESS_MANIFEST_SCHEMA; revision:number; generatedAt:string; expiresAt:string; channel:"recommended"
 npmPins:{schema:"codevalanche.cli-update.qualified-pins@1";generated:string;packages:CodevalancheHarnessNpmPin[]}
 codexPack?:CodevalancheHarnessCodexPack
}
export type CodevalancheHarnessManifestEnvelope = { bytes:string; signature:string }
export type CodevalancheHarnessManifestResult = {
 ok:boolean; code:string|null; manifest?:CodevalancheHarnessManifest; ignoredPackages?:string[]
 eligibility?:Record<string,{code:string|null;minAppVersion?:string}>
}
const knownPackages = new Set(["@anthropic-ai/claude-code","@google/gemini-cli","@moonshot-ai/kimi-code"])
const exactVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u
const sha256 = /^[a-f0-9]{64}$/u
const record = (value:unknown):value is Record<string,unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const keys = (value:Record<string,unknown>, allowed:readonly string[]) => Object.keys(value).every(key=>allowed.includes(key))
const nonempty = (value:unknown):value is string => typeof value === "string" && trimHarnessText(value).length>0
const version = (value:unknown):value is string => typeof value === "string" && value.length<=128 && exactVersion.test(value) && value.split("-",1)[0].split(".").every(part=>BigInt(part)<=BigInt("18446744073709551615"))
const hex = (value:unknown):value is string => typeof value === "string" && sha256.test(value)
const base64 = (value:unknown,length?:number):value is string => typeof value === "string" && /^[A-Za-z0-9+/]+={0,2}$/u.test(value) && Buffer.from(value,"base64").toString("base64")===value && (length===undefined || Buffer.from(value,"base64").length===length)
const integrity = (value:unknown):value is string => typeof value === "string" && value.startsWith("sha512-") && base64(value.slice(7),64)
const fail = (code="harness_manifest_invalid"):CodevalancheHarnessManifestResult => ({ok:false,code})
export const normalizeCodevalancheHarnessManifestBytes = (bytes:string) => bytes.replace(/\r\n/gu,"\n")

export function compareCodevalancheHarnessVersions(a:string,b:string):number {
 if(!version(a)||!version(b)) throw new Error("harness_manifest_version_invalid")
 const split=(value:string):[string,string|undefined]=>{const index=value.indexOf("-");return index<0?[value,undefined]:[value.slice(0,index),value.slice(index+1)]}
 const [ac,ap]=split(a), [bc,bp]=split(b)
 const aa=ac.split(".").map(BigInt),bb=bc.split(".").map(BigInt)
 for(let i=0;i<3;i++) if(aa[i]!==bb[i]) return aa[i]>bb[i]?1:-1
 if(ap===bp) return 0
 if(ap===undefined) return 1
 if(bp===undefined) return -1
 const ax=ap.split("."), bx=bp.split(".")
 for(let i=0;i<Math.max(ax.length,bx.length);i++) {
  if(ax[i]===bx[i]) continue
  if(ax[i]===undefined) return -1
  if(bx[i]===undefined) return 1
  const an=/^\d+$/u.test(ax[i]),bn=/^\d+$/u.test(bx[i])
  if(an&&bn) return BigInt(ax[i])>BigInt(bx[i])?1:-1
  if(an!==bn) return an?-1:1
  return ax[i]>bx[i]?1:-1
 }
 return 0
}

/** The one Ed25519 SPKI PEM spelling both verifiers accept, or null. */
function harnessManifestPublicKey(publicKeyPem:string):crypto.KeyObject|null {
 try {
  // JS and Rust disagree on trimming NEL/BOM. Refuse either spelling rather
  // than broadening either verifier's cryptographic encoding acceptance.
  if(typeof publicKeyPem!=="string"||/[\u0085\ufeff]/u.test(publicKeyPem)) return null
  const lines=publicKeyPem.split("\n").map(trimHarnessText),end=lines.indexOf("-----END PUBLIC KEY-----")
  if(lines[0]!=="-----BEGIN PUBLIC KEY-----"||end<2||lines.slice(end+1).some(Boolean)) return null
  const rawLines=publicKeyPem.split("\n").map(line=>line.replace(/\r$/u,""))
  if(rawLines[0]!==lines[0]||rawLines[end]!==lines[end]) return null
  const body=lines.slice(1,end)
  if(body.some(line=>!line||!/^[A-Za-z0-9+/=]+$/u.test(line))) return null
  const encodedKey=body.join(""),spki=Buffer.from(encodedKey,"base64"),prefix=Buffer.from("302a300506032b6570032100","hex")
  if(spki.length!==44||!spki.subarray(0,12).equals(prefix)||spki.toString("base64")!==encodedKey) return null
  const key=crypto.createPublicKey(publicKeyPem)
  return key.asymmetricKeyType==="ed25519"?key:null
 } catch { return null }
}

export function verifyCodevalancheHarnessManifestSignature(bytes:string,signature:string,publicKeyPem:string):boolean {
 return verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(bytes,signature,[publicKeyPem])
}

/** A signature verifies when ANY trusted key made it; an empty list trusts nothing. */
export function verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(bytes:string,signature:string,trustedKeyPems:readonly string[]):boolean {
 return verifyCodevalancheHarnessSignedDocumentWithTrustedKeys(CODEVALANCHE_HARNESS_MANIFEST_DOMAIN,CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES,bytes,signature,trustedKeyPems)
}

/**
 * W7-MODELS: the same Ed25519 check under another document's domain, so a
 * sibling document on the harness-manifest release (the model catalog) is
 * signed by the same trusted keys and neither signature replays as the other.
 */
export function verifyCodevalancheHarnessSignedDocumentWithTrustedKeys(domain:string,maxBytes:number,bytes:string,signature:string,trustedKeyPems:readonly string[]):boolean {
 try {
  const encodedSignature=trimHarnessSignatureText(signature)
  if(typeof domain!=="string"||!domain.endsWith("\n")||!harnessTextWellFormed(bytes)||Buffer.byteLength(bytes,"utf8")>maxBytes || Buffer.byteLength(signature,"utf8")>CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES || !base64(encodedSignature,64)) return false
  const message=Buffer.from(domain+normalizeCodevalancheHarnessManifestBytes(bytes)),raw=Buffer.from(encodedSignature,"base64")
  return trustedKeyPems.some(publicKeyPem=>{const key=harnessManifestPublicKey(publicKeyPem);return !!key&&crypto.verify(null,message,key,raw)})
 } catch { return false }
}

// The keys this build trusts for recommendations: ONE file in
// desktop/runtime-packs, shipped as a resource and compiled into the native
// host (desktop/native/rust/codevalanche-cli-update/src/main.rs). Any listed
// key verifies; `role` records who holds it (owner | robot) and never widens
// what a key may sign. Appending a key is safe. ROTATION RULE: every read
// re-verifies the persisted high-water record against this list, so an EXE
// that drops the key which signed an installation's floor strands it with
// harness_manifest_high_water_invalid and refresh stops there. Before any EXE
// removes a key, publish a higher revision signed by a key that stays, and
// let installations accept it.
const CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_SCHEMA = "codevalanche.harness-manifest.trusted-keys@1"
export const CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE = "codevalanche-harness-manifest-trusted-keys.json"
export const CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_MAX_BYTES = 16_384
const trustedKeysMaxEntries = 8
export type CodevalancheHarnessManifestTrustedKey = { id:string; role:"owner"|"robot"; publicKeyPem:string }

/** Strict and shared with Rust (tests/fixtures/harness-manifest-signed-corpus.json): closed fields,
 * 1..8 entries, unique ids and keys, at least one owner. Anything else trusts nothing. */
export function parseCodevalancheHarnessManifestTrustedKeys(text:string):CodevalancheHarnessManifestTrustedKey[] {
 const invalid=():never=>{throw new Error("harness_manifest_trusted_keys_invalid")}
 if(typeof text!=="string"||Buffer.byteLength(text,"utf8")>CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_MAX_BYTES) return invalid()
 let value:unknown
 try { value=parseHarnessSignedJson(text) } catch { return invalid() }
 if(!record(value)||Object.keys(value).length!==2||!keys(value,["schema","keys"])||value.schema!==CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_SCHEMA
  ||!Array.isArray(value.keys)||value.keys.length<1||value.keys.length>trustedKeysMaxEntries) return invalid()
 const ids=new Set<string>(),spkis=new Set<string>(),trusted:CodevalancheHarnessManifestTrustedKey[]=[]
 for(const entry of value.keys as unknown[]) {
  if(!record(entry)||Object.keys(entry).length!==3||!keys(entry,["id","role","publicKeyPem"])) return invalid()
  const {id,role,publicKeyPem}=entry
  if(typeof id!=="string"||!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(id)||ids.has(id)||(role!=="owner"&&role!=="robot")||typeof publicKeyPem!=="string") return invalid()
  const spki=harnessManifestPublicKey(publicKeyPem)?.export({type:"spki",format:"der"}).toString("base64")
  if(!spki||spkis.has(spki)) return invalid()
  ids.add(id);spkis.add(spki);trusted.push({id,role,publicKeyPem})
 }
 return trusted.some(key=>key.role==="owner")?trusted:invalid()
}

function validPin(value:unknown):value is CodevalancheHarnessNpmPin {
 if(!record(value)||!keys(value,["packageName","version","integrity","qualification","nativePackage","minAppVersion"])) return false
 if(!nonempty(value.packageName)||!version(value.version)||!integrity(value.integrity)||!nonempty(value.qualification)) return false
 if(value.minAppVersion!==undefined&&!version(value.minAppVersion)) return false
 if(value.packageName!=="@anthropic-ai/claude-code") return value.nativePackage===undefined
 const native=value.nativePackage
 return record(native)&&keys(native,["packageName","version","integrity","executableSize","executableSha256"])
  &&native.packageName==="@anthropic-ai/claude-code-win32-x64"&&native.version===value.version&&integrity(native.integrity)
  &&Number.isSafeInteger(native.executableSize)&&(native.executableSize as number)>0&&hex(native.executableSha256)
}

export function resolveCodevalancheHarnessCodexPackSource(pack:CodevalancheHarnessCodexPack):CodevalancheRuntimePackSource|null {
 const compiled=listCodevalancheRuntimePackSources().find(source=>source.packId==="codex-cli-win32-x64")
 if(!compiled||compiled.publisher.kind!=="authenticode+npm"||!record(pack)||!keys(pack,["cliVersion","minAppVersion","descriptor","descriptorSha256","executableSha256","archive","publisher"])) return null
 if(!version(pack.cliVersion)||(pack.minAppVersion!==undefined&&!version(pack.minAppVersion))||!nonempty(pack.descriptor)||!hex(pack.descriptorSha256)||!hex(pack.executableSha256)) return null
 if(crypto.createHash("sha256").update(pack.descriptor).digest("hex")!==pack.descriptorSha256) return null
 if(!record(pack.archive)||!keys(pack.archive,["sizeBytes","sha256","sha512"])||!Number.isSafeInteger(pack.archive.sizeBytes)||pack.archive.sizeBytes<1||pack.archive.sizeBytes>400_000_000||!hex(pack.archive.sha256)||!base64(pack.archive.sha512,64)) return null
 if(!record(pack.publisher)||!keys(pack.publisher,["version","npmSignature","thumbprintSha256"])||pack.publisher.version!==`${pack.cliVersion}-win32-x64`||!base64(pack.publisher.npmSignature)||!hex(pack.publisher.thumbprintSha256)) return null
 let json:unknown
 try { json=parseHarnessSignedJson(pack.descriptor,"descriptor") } catch { return null }
 if(!record(json)||!keys(json,["format","packId","engine","engineVersion","packRevision","os","arch","accelerators","artifactFormats","operations","protocolVersions","entrypoint","payload"])) return null
 const descriptor=readCodevalancheRuntimePackDescriptor(json)
 if(!descriptor||descriptor.format!==CODEVALANCHE_RUNTIME_PACK_FORMAT||descriptor.packId!==compiled.packId||descriptor.engine!=="OpenAI Codex CLI"||descriptor.engineVersion!==pack.cliVersion||descriptor.entrypoint!=="bin/codex.exe") return null
 for(const [field,expected] of Object.entries({os:["windows"],arch:["x64"],accelerators:["cpu"],artifactFormats:["native-cli"],operations:["codex"],protocolVersions:[1]})) if(JSON.stringify(json[field])!==JSON.stringify(expected)) return null
 if(!Array.isArray(json.payload)||json.payload.some(file=>!record(file)||!keys(file,["file","sizeBytes","sha256"]))) return null
 if(descriptor.payload.find(file=>file.file===descriptor.entrypoint)?.sha256!==pack.executableSha256) return null
 return {
  ...compiled,descriptorFile:`codex-cli-${pack.cliVersion}-win32-x64.codevalanche-runtime-pack.json`,descriptorSha256:pack.descriptorSha256,
  archive:{...compiled.archive,file:`openai-codex-${pack.cliVersion}-win32-x64.tgz`,url:`https://registry.npmjs.org/@openai/codex/-/codex-${pack.cliVersion}-win32-x64.tgz`,...pack.archive},
  publisher:{...compiled.publisher,...pack.publisher},
 }
}

export function parseCodevalancheHarnessManifest(bytes:string):CodevalancheHarnessManifestResult {
 if(Buffer.byteLength(bytes,"utf8")>CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES) return fail("harness_manifest_too_large")
 let value:unknown
 try { value=parseHarnessSignedJson(normalizeCodevalancheHarnessManifestBytes(bytes),"manifest",knownPackages) } catch { return fail() }
 if(!record(value)||!keys(value,["schema","revision","generatedAt","expiresAt","channel","npmPins","codexPack"])||value.schema!==CODEVALANCHE_HARNESS_MANIFEST_SCHEMA||value.channel!=="recommended"||!Number.isSafeInteger(value.revision)||(value.revision as number)<1) return fail()
 const validDate=(date:unknown):date is string=>typeof date==="string"&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(date)&&Number(date.slice(0,4))>=1970&&Number.isFinite(Date.parse(date))&&new Date(date).toISOString()===date.replace(/(?<!\.\d{3})Z$/u,".000Z")
 if(!validDate(value.generatedAt)||!validDate(value.expiresAt)||Date.parse(value.expiresAt)<=Date.parse(value.generatedAt)) return fail()
 const pins=value.npmPins
 if(!record(pins)||!keys(pins,["schema","generated","packages"])||pins.schema!=="codevalanche.cli-update.qualified-pins@1"||!nonempty(pins.generated)||!Array.isArray(pins.packages)) return fail()
 const seen=new Set<string>(),accepted:CodevalancheHarnessNpmPin[]=[],ignoredPackages:string[]=[]
 for(const pin of pins.packages) {
  if(record(pin)&&nonempty(pin.packageName)&&!knownPackages.has(pin.packageName)) {ignoredPackages.push(pin.packageName);continue}
  if(!validPin(pin)||seen.has(pin.packageName)) return fail("harness_manifest_pin_invalid")
  seen.add(pin.packageName)
  accepted.push(pin)
 }
 if(value.codexPack!==undefined&&!resolveCodevalancheHarnessCodexPackSource(value.codexPack as CodevalancheHarnessCodexPack)) return fail("harness_manifest_codex_invalid")
 return {ok:true,code:null,manifest:{...value,npmPins:{...pins,packages:accepted}} as CodevalancheHarnessManifest,ignoredPackages}
}

export function acceptCodevalancheHarnessManifest(previous:CodevalancheHarnessManifestEnvelope|null,next:CodevalancheHarnessManifestEnvelope,options:{now:number;appVersion:string;minRevision:number;publicKeyPem?:string;trustedKeyPems?:readonly string[];verifySignature?:(bytes:string,signature:string)=>boolean}):CodevalancheHarnessManifestResult {
 let verified=false
 const trustedKeyPems=options.trustedKeyPems??(options.publicKeyPem?[options.publicKeyPem]:[])
 try{verified=options.verifySignature?options.verifySignature(next.bytes,next.signature):verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(next.bytes,next.signature,trustedKeyPems)}catch{return fail("harness_manifest_signature_invalid")}
 if(!verified) return fail("harness_manifest_signature_invalid")
 const result=parseCodevalancheHarnessManifest(next.bytes)
 if(!result.ok||!result.manifest) return result
 const manifest=result.manifest
 if(!Number.isSafeInteger(options.minRevision)||options.minRevision<1||manifest.revision<Math.max(options.minRevision,HARNESS_MANIFEST_MIN_REVISION)) return fail("harness_manifest_revision_rollback")
 if(previous) {
  const old=parseCodevalancheHarnessManifest(previous.bytes)
  if(!old.ok||!old.manifest) return fail("harness_manifest_previous_invalid")
  if(manifest.revision<old.manifest.revision) return fail("harness_manifest_revision_rollback")
  if(manifest.revision===old.manifest.revision&&normalizeCodevalancheHarnessManifestBytes(next.bytes)!==normalizeCodevalancheHarnessManifestBytes(previous.bytes)) return fail("harness_manifest_revision_conflict")
 }
 if(!Number.isFinite(options.now)||!version(options.appVersion)) return fail("harness_manifest_version_invalid")
 if(Date.parse(manifest.generatedAt)>options.now+24*60*60*1000) return fail("harness_manifest_future")
 if(Date.parse(manifest.expiresAt)<=options.now) return fail("harness_manifest_expired")
 const eligibility:NonNullable<CodevalancheHarnessManifestResult["eligibility"]>={}
 // A floor is compared with the app's release number, not its build label (1.0.0-stable-<sha> meets a 1.0.0 floor).
 const appRelease=readCodevalancheDesktopReleaseVersion(options.appVersion)
 for(const pin of manifest.npmPins.packages) eligibility[pin.packageName]={code:pin.minAppVersion&&compareCodevalancheHarnessVersions(appRelease,pin.minAppVersion)<0?"harness_manifest_app_too_old":null,...(pin.minAppVersion?{minAppVersion:pin.minAppVersion}:{})}
 if(manifest.codexPack) eligibility["codex-cli-win32-x64"]={code:manifest.codexPack.minAppVersion&&compareCodevalancheHarnessVersions(appRelease,manifest.codexPack.minAppVersion)<0?"harness_manifest_app_too_old":null,...(manifest.codexPack.minAppVersion?{minAppVersion:manifest.codexPack.minAppVersion}:{})}
 return {...result,eligibility}
}
