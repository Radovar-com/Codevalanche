import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { test } from "node:test"
import { createCodevalancheHarnessManifestStore } from "../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts"
import { createCodevalancheOutboundFetch, createCodevalancheOutboundHttpClient, type CodevalancheOutboundDispatchPlan } from "../../lib/runtime/codevalancheOutboundHttpClient.ts"
const pins=JSON.parse(fs.readFileSync(new URL("../../desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json",import.meta.url),"utf8"))
const key=crypto.generateKeyPairSync("ed25519"),pem=key.publicKey.export({type:"spki",format:"pem"}).toString()
const scratch=path.join(os.tmpdir(),`codevalanche-harness-store-tests-${crypto.randomUUID()}`)
fs.mkdirSync(scratch,{recursive:true})
function setup(name:string) {
 const root=path.join(scratch,`${name}-${crypto.randomUUID()}`); fs.mkdirSync(root)
 let now=Date.parse("2026-10-09T00:00:00Z"),revision=1,calls=0,offline=false
 const bytes=()=>JSON.stringify({schema:"codevalanche.harness-manifest@1",revision,generatedAt:"2026-10-08T00:00:00Z",expiresAt:"2026-10-10T00:00:00Z",channel:"recommended",npmPins:pins})+"\n"
 const fetchImpl=async (url:string,init?:RequestInit) => {calls++;assert.equal(init?.method,"GET");assert.equal(init?.redirect,"follow");assert.equal(new Headers(init?.headers).has("Authorization"),false);assert.equal(new Headers(init?.headers).has("Cookie"),false);if(offline)throw Error("offline");return new Response(url.endsWith(".sig")?crypto.sign(null,Buffer.from("codevalanche.harness-manifest@1\n"+bytes()),key.privateKey).toString("base64"):bytes())}
 const store=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.8900",now:()=>now},{publicKeyPem:pem,fetchImpl})
 return {root,store,calls:()=>calls,advance:(ms:number)=>now+=ms,revision:(r:number)=>revision=r,offline:()=>offline=true}
}
test("verified fetch persists the exact signed pair and offline retains last accepted", async()=>{
 const f=setup("offline");assert.equal(f.store.read().status,"missing");const accepted=await f.store.refresh();assert.equal(accepted.status,"accepted");assert.equal(f.calls(),2)
 assert.equal(fs.existsSync(path.join(f.root,"harness-manifest","accepted.json")),true)
 f.offline();f.advance(16*60*1000);const retained=await f.store.refresh();assert.equal(retained.manifest?.revision,1);assert.equal(retained.errorCode,"harness_manifest_download_failed")
 const second=createCodevalancheHarnessManifestStore({stateRoot:f.root,appVersion:"0.2.8900"},{publicKeyPem:pem,fetchImpl:async()=>{throw Error("never")}});assert.equal(second.read().manifest?.revision,1)
})
test("request coalescing, same TTL triggers and no idle timer", async()=>{
 const f=setup("ttl");await Promise.all([f.store.refresh(),f.store.refresh(),f.store.refresh()]);assert.equal(f.calls(),2)
 f.advance(14*60*1000);await f.store.refresh();assert.equal(f.calls(),2)
 f.advance(2*60*1000);await f.store.refresh();assert.equal(f.calls(),4)
 f.advance(7*60*60*1000);assert.equal(f.calls(),4)
 await f.store.refresh({reason:"inventory"});assert.equal(f.calls(),6);f.advance(60*60*1000);await f.store.refresh({reason:"inventory"});assert.equal(f.calls(),6)
})
test("expired accepted record is visible but cannot authorize activation",async()=>{const f=setup("expired");await f.store.refresh();f.advance(2*24*60*60*1000);f.offline();const state=await f.store.refresh();assert.equal(state.status,"expired");assert.equal(state.canActivate,false);assert.equal(state.manifest?.revision,1)})
test("revision rollback and changed equal revision leave last accepted unchanged",async()=>{const f=setup("revision");f.revision(2);await f.store.refresh();f.revision(1);const state=await f.store.refresh({fresh:true});assert.equal(state.manifest?.revision,2);assert.equal(state.errorCode,"harness_manifest_revision_rollback")})
test("a high-water accepted under key A still reads and advances once the list is [A, B]",async()=>{
 const robot=crypto.generateKeyPairSync("ed25519"),robotPem=robot.publicKey.export({type:"spki",format:"pem"}).toString()
 const now=()=>Date.parse("2026-10-09T00:00:00Z"),served={revision:1,signer:key.privateKey}
 const bytes=()=>JSON.stringify({schema:"codevalanche.harness-manifest@1",revision:served.revision,generatedAt:"2026-10-08T00:00:00Z",expiresAt:"2026-12-07T00:00:00Z",channel:"recommended",npmPins:pins})+"\n"
 const fetchImpl=async(url:string)=>new Response(url.endsWith(".sig")?crypto.sign(null,Buffer.from("codevalanche.harness-manifest@1\n"+bytes()),served.signer).toString("base64"):bytes())
 const root=path.join(scratch,`key-list-${crypto.randomUUID()}`)
 const before=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.8900",now},{trustedKeyPems:[pem],fetchImpl})
 assert.equal((await before.refresh()).manifest?.revision,1)
 served.revision=2;served.signer=robot.privateKey
 const after=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.8900",now},{trustedKeyPems:[pem,robotPem],fetchImpl})
 const floor=after.read()
 assert.equal(floor.canActivate,true,`${floor.errorCode}`);assert.equal(floor.manifest?.revision,1)
 const advanced=await after.refresh({fresh:true})
 assert.equal(advanced.canActivate,true,`${advanced.errorCode}`);assert.equal(advanced.manifest?.revision,2,"the robot-signed revision advances the owner-signed floor")
 // The rotation hazard the key list documents: an EXE that drops the key
 // which signed the persisted floor can no longer read that floor.
 const dropped=path.join(scratch,`key-list-dropped-${crypto.randomUUID()}`)
 served.revision=1;served.signer=key.privateKey
 await createCodevalancheHarnessManifestStore({stateRoot:dropped,appVersion:"0.2.8900",now},{trustedKeyPems:[pem],fetchImpl}).refresh()
 assert.equal(createCodevalancheHarnessManifestStore({stateRoot:dropped,appVersion:"0.2.8900",now},{trustedKeyPems:[robotPem],fetchImpl}).read().errorCode,"harness_manifest_high_water_invalid")
})
test("untrusted redirects refuse without requesting destination",async()=>{const f=setup("redirect");let calls=0;const store=createCodevalancheHarnessManifestStore({stateRoot:path.join(f.root,"other"),appVersion:"0.2.8900"},{publicKeyPem:pem,fetchImpl:async()=>{calls++;return new Response(null,{status:302,headers:{location:"https://attacker.invalid/manifest"}})}});assert.equal((await store.refresh()).errorCode,"harness_manifest_redirect_refused");assert.equal(calls,1)})
test("stream size limit cancels before reading the rest",async()=>{const f=setup("large");let reads=0,cancelled=false;const store=createCodevalancheHarnessManifestStore({stateRoot:path.join(f.root,"other"),appVersion:"0.2.8900"},{publicKeyPem:pem,fetchImpl:async()=>new Response(new ReadableStream({pull(c){reads++;c.enqueue(new Uint8Array(250000))},cancel(){cancelled=true}}))});assert.equal((await store.refresh()).errorCode,"harness_manifest_too_large");assert.equal(cancelled,true);assert.ok(reads<=6)})

// Robot run 38075203336 (10 Oct 2026) published the first pair and its own check could not read it back:
// GitHub answers every release download with a 302, and the store asked the outbound door for
// redirect "manual", which the door refuses outright (redirect_forbidden) instead of handing the 302 back.
// No installed build could ever read a published list. Through the REAL door code, with only transport injected:
test("the store reads a published pair through the outbound door across GitHub's 302", async()=>{
 const root=path.join(scratch,`door-${crypto.randomUUID()}`);fs.mkdirSync(root)
 const bytes=JSON.stringify({schema:"codevalanche.harness-manifest@1",revision:1,generatedAt:"2026-10-08T00:00:00Z",expiresAt:"2026-10-10T00:00:00Z",channel:"recommended",npmPins:pins})+"\n"
 const signature=crypto.sign(null,Buffer.from("codevalanche.harness-manifest@1\n"+bytes),key.privateKey).toString("base64")
 const plans:CodevalancheOutboundDispatchPlan[]=[]
 const client=createCodevalancheOutboundHttpClient({
  resolve:async hostname=>[{address:hostname==="github.com"?"140.82.121.3":"185.199.108.133",family:4}],
  dispatch:async plan=>{plans.push(plan)
   if(plan.url.hostname==="github.com")return new Response(null,{status:302,headers:{Location:`https://release-assets.githubusercontent.com/github-production-release-asset/1/${plan.url.pathname.endsWith(".sig")?"sig":"json"}?sp=r`}})
   return new Response(plan.url.pathname.endsWith("/sig")?signature:bytes,{status:200})},
 })
 const store=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.8900",now:()=>Date.parse("2026-10-09T00:00:00Z")},{publicKeyPem:pem,fetchImpl:createCodevalancheOutboundFetch("artifact_download",client)})
 const state=await store.refresh()
 assert.equal(state.errorCode,null);assert.equal(state.status,"accepted");assert.equal(state.manifest?.revision,1)
 assert.deepEqual(plans.map(plan=>plan.url.hostname),["github.com","release-assets.githubusercontent.com","github.com","release-assets.githubusercontent.com"])
})
