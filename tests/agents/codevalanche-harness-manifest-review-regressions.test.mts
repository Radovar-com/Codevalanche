import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import test from "node:test"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import {createProbeProfile,profileEnvironment,assertEnvironmentIsolated} from "../../scripts/probes/lib/probe-profile.mjs"
import { acceptCodevalancheHarnessManifest, compareCodevalancheHarnessVersions } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"

const pins = JSON.parse(fs.readFileSync(new URL("../../desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json", import.meta.url), "utf8"))
const clock = Date.parse("2026-10-09T00:00:00Z")
const pair = crypto.generateKeyPairSync("ed25519")
const publicKeyPem = pair.publicKey.export({type:"spki",format:"pem"}).toString()
const encode = (revision:number, extraPins:unknown[] = []) => JSON.stringify({schema:"codevalanche.harness-manifest@1",revision,
  generatedAt:"2026-10-08T00:00:00Z",expiresAt:"2026-12-07T00:00:00Z",channel:"recommended",
  npmPins:{...pins,packages:[...pins.packages,...extraPins]}})+"\n"
const sign = (bytes:string) => crypto.sign(null,Buffer.from("codevalanche.harness-manifest@1\n"+bytes),pair.privateKey).toString("base64")
const repo=fileURLToPath(new URL("../../",import.meta.url))
const scratch=path.join(os.tmpdir(),`codevalanche-harness-manifest-review-${crypto.randomUUID()}`)
function childEnvironment(root:string) {
  const profile=createProbeProfile({runRoot:root,name:`child-${crypto.randomUUID()}`})
  const systemRoot=process.env.SystemRoot||process.env.WINDIR||"C:\\Windows"
  const env={...profileEnvironment(profile),...(process.platform==="win32"?{SystemRoot:systemRoot,WINDIR:systemRoot,ComSpec:path.join(systemRoot,"System32","cmd.exe"),PATHEXT:".COM;.EXE;.BAT;.CMD"}:{}),
    PATH:[path.dirname(process.execPath),process.platform==="win32"?path.join(systemRoot,"System32"):"/usr/bin",process.platform==="win32"?systemRoot:"/bin"].join(path.delimiter),CODEVALANCHE_DESKTOP_NODE_EXECUTABLE:process.execPath}
  assertEnvironmentIsolated(profile,env)
  return env
}
function freshRead(root:string) {
  const keyFile=path.join(root,"public.pem");fs.writeFileSync(keyFile,publicKeyPem)
  const source=`import fs from 'node:fs';import {createCodevalancheHarnessManifestStore} from './tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts';const store=createCodevalancheHarnessManifestStore({stateRoot:process.argv[1],appVersion:'0.2.9000',now:()=>${clock}},{publicKeyPem:fs.readFileSync(process.argv[2],'utf8'),fetchImpl:async()=>{throw Error('offline')}});console.log(JSON.stringify(await store.refresh({fresh:true})));`
  const result=spawnSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",source,root,keyFile],{cwd:repo,encoding:"utf8",env:childEnvironment(root)})
  assert.equal(result.status,0,result.stderr)
  return JSON.parse(result.stdout.trim()) as {status:string;canActivate:boolean;manifest?:{revision:number};errorCode:string|null}
}

test("an interrupted signature publication durably retains its floor and repairs aliases after an actual restart", async (t) => {
  const root = path.join(scratch, crypto.randomUUID())
  fs.mkdirSync(root,{recursive:true})
  let failSignatureRename = false
  t.mock.module("node:fs", {namedExports:{...fs,renameSync:(from:fs.PathLike,to:fs.PathLike) => {
    if(failSignatureRename && String(to).endsWith("accepted.sig")) throw Object.assign(new Error("synthetic sharing failure"),{code:"EACCES"})
    return fs.renameSync(from,to)
  }}})
  const {createCodevalancheHarnessManifestStore} = await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?independent_pair_failure")
  let revision = 1
  const store = createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",now:()=>clock}, {
    publicKeyPem,fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(revision)):encode(revision))
  })
  assert.equal((await store.refresh()).manifest?.revision,1)
  revision=2;failSignatureRename=true
  const interrupted=await store.refresh({fresh:true})
  assert.equal(interrupted.manifest?.revision,2,"the signed high-water record must commit before either alias")
  assert.equal(interrupted.canActivate,false,"an unusable alias pair must not authorize a memory-only recommendation")
  assert.equal(interrupted.status,"unavailable")
  const highWater=JSON.parse(fs.readFileSync(path.join(root,"harness-manifest","high-water.json"),"utf8"))
  assert.deepEqual(Object.keys(highWater),["schema","bytes","signature"])
  assert.equal(highWater.schema,"codevalanche.harness-manifest.high-water@1")
  assert.equal(highWater.bytes,encode(2))
  assert.equal(highWater.signature,sign(encode(2)))
  failSignatureRename=false
  const reboot=freshRead(root)
  assert.equal(reboot.manifest?.revision,2)
  assert.equal(reboot.canActivate,true)
  const bytes=fs.readFileSync(store.paths.manifest,"utf8"),signature=fs.readFileSync(store.paths.signature,"utf8").trim()
  assert.equal(crypto.verify(null,Buffer.from("codevalanche.harness-manifest@1\n"+bytes),pair.publicKey,Buffer.from(signature,"base64")),true,
    "fresh-process repair must publish a matching signed pair")
})

test("a real Windows signature sharing violation keeps activation closed until restart repair", async () => {
  if(process.platform!=="win32") return
  const {createCodevalancheHarnessManifestStore}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?real_sharing_failure")
  const root=path.join(scratch,crypto.randomUUID());let revision=1
  const store=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",now:()=>clock},{publicKeyPem,
    fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(revision)):encode(revision))})
  await store.refresh()
  const holderScript=path.join(root,"hold-signature.ps1")
  fs.writeFileSync(holderScript,"param([string]$HeldFile)\n$ErrorActionPreference='Stop'\n$held=[System.IO.File]::Open($HeldFile,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read)\n[Console]::Out.WriteLine('held')\n[Console]::Out.Flush()\n[Console]::ReadLine() | Out-Null\n$held.Dispose()\n")
  const holderEnv=childEnvironment(root)
  const holder=spawn(path.join(holderEnv.SystemRoot!,"System32","WindowsPowerShell","v1.0","powershell.exe"),["-NoProfile","-NonInteractive","-File",holderScript,store.paths.signature],{stdio:["pipe","pipe","pipe"],windowsHide:true,env:holderEnv})
  const holderExit=once(holder,"exit");let holderError="";holder.stderr!.on("data",bytes=>holderError+=String(bytes))
  try {
    const first=await Promise.race([once(holder.stdout!,"data",{signal:AbortSignal.timeout(5000)}),holderExit.then(()=>{throw Error(`signature holder exited early: ${holderError}`)})])
    assert.match(String(first[0]),/held/u)
    revision=2
    const failed=await store.refresh({fresh:true})
    assert.equal(failed.canActivate,false)
    assert.equal(failed.status,"unavailable")
    assert.equal(failed.manifest?.revision,2)
    const stillHeld=freshRead(root)
    assert.equal(stillHeld.canActivate,false)
    assert.equal(stillHeld.manifest?.revision,2)
  } finally {holder.stdin!.end("release\n");await holderExit}
  assert.equal(freshRead(root).canActivate,true)
})

test("fresh-process rollback of aliases cannot lower a durable signed high-water record", async () => {
  const {createCodevalancheHarnessManifestStore}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?rollback_floor")
  const root=path.join(scratch,crypto.randomUUID())
  const store=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",now:()=>clock},{publicKeyPem,
    fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(3)):encode(3))})
  await store.refresh()
  fs.writeFileSync(store.paths.manifest,encode(1));fs.writeFileSync(store.paths.signature,sign(encode(1)))
  const reboot=freshRead(root)
  assert.equal(reboot.manifest?.revision,3)
  assert.equal(reboot.canActivate,true)
  assert.equal(fs.readFileSync(store.paths.manifest,"utf8"),encode(3))
})

test("malformed or hard-linked high-water files fail closed even beside a valid alias pair", async () => {
  const {createCodevalancheHarnessManifestStore}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?invalid_floor")
  for(const kind of ["malformed","unknown-key","tampered","hardlink","oversized"]) {
    const root=path.join(scratch,crypto.randomUUID())
    const store=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",now:()=>clock},{publicKeyPem,
      fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(2)):encode(2))})
    await store.refresh();const highWater=path.join(root,"harness-manifest","high-water.json")
    if(kind==="malformed") fs.writeFileSync(highWater,"{")
    if(kind==="unknown-key") fs.writeFileSync(highWater,JSON.stringify({schema:"codevalanche.harness-manifest.high-water@1",bytes:encode(2),signature:sign(encode(2)),extra:true}))
    if(kind==="tampered") fs.writeFileSync(highWater,JSON.stringify({schema:"codevalanche.harness-manifest.high-water@1",bytes:encode(3),signature:sign(encode(2))}))
    if(kind==="hardlink") fs.linkSync(highWater,path.join(root,"linked-floor.json"))
    if(kind==="oversized") fs.writeFileSync(highWater," ".repeat(6_001_513))
    const reboot=freshRead(root)
    assert.equal(reboot.canActivate,false,kind)
    assert.equal(reboot.status,"unavailable",kind)
    assert.equal(reboot.errorCode,"harness_manifest_high_water_invalid",kind)
  }
})

test("a valid legacy alias pair seeds a durable floor and expired floor remains non-activating after restart", async () => {
  const root=path.join(scratch,crypto.randomUUID()),directory=path.join(root,"harness-manifest")
  fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(path.join(directory,"accepted.json"),encode(4));fs.writeFileSync(path.join(directory,"accepted.sig"),sign(encode(4)))
  assert.equal(freshRead(root).manifest?.revision,4)
  assert.equal(fs.existsSync(path.join(directory,"high-water.json")),true)
  const expired=encode(5).replace("2026-12-07T00:00:00Z","2026-10-08T23:59:59Z")
  fs.writeFileSync(path.join(directory,"high-water.json"),JSON.stringify({schema:"codevalanche.harness-manifest.high-water@1",bytes:expired,signature:sign(expired)}))
  const reboot=freshRead(root)
  assert.equal(reboot.manifest?.revision,5)
  assert.equal(reboot.status,"expired")
  assert.equal(reboot.canActivate,false)
  assert.equal(fs.readFileSync(path.join(directory,"accepted.json"),"utf8"),expired)
})

test("a signed unknown future package does not reject known supported entries", () => {
  const bytes=encode(1,[{packageName:"@future/cli",version:"1.0.0",integrity:pins.packages[1].integrity,qualification:"future",
    futureMetadata:{nativePlatform:"win32-x64"}}])
  const result=acceptCodevalancheHarnessManifest(null,{bytes,signature:sign(bytes)}, {now:clock,appVersion:"0.2.9000",minRevision:1,publicKeyPem})
  assert.equal(result.ok,true,"forward-compatible unknown package rows must be ignored")
  assert.deepEqual(result.ignoredPackages,["@future/cli"])
  assert.equal(result.manifest?.npmPins.packages.length,pins.packages.length)
  const knownMalformed=JSON.parse(bytes);knownMalformed.npmPins.packages[1].futureMetadata=true
  const malformedBytes=JSON.stringify(knownMalformed)
  assert.equal(acceptCodevalancheHarnessManifest(null,{bytes:malformedBytes,signature:sign(malformedBytes)},{now:clock,appVersion:"0.2.9000",minRevision:1,publicKeyPem}).code,"harness_manifest_pin_invalid")
})

test("hyphenated prerelease identifiers retain their full version identity", () => {
  assert.equal(compareCodevalancheHarnessVersions("1.0.0-alpha-1","1.0.0-alpha-2"),-1)
  assert.equal(compareCodevalancheHarnessVersions("1.0.0-alpha-2","1.0.0-alpha-1"),1)
  assert.equal(compareCodevalancheHarnessVersions("1.0.0-alpha-1.9","1.0.0-alpha-1.10"),-1)
  assert.equal(compareCodevalancheHarnessVersions("1.0.0-alpha-1","1.0.0"),-1)
})

test("equal-revision conflicting aliases repair to the signed floor and CRLF aliases preserve the same identity", async () => {
  const {createCodevalancheHarnessManifestStore}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?equal_identity")
  const root=path.join(scratch,crypto.randomUUID())
  const store=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",now:()=>clock},{publicKeyPem,
    fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(2)):encode(2))})
  await store.refresh()
  const conflicting=encode(2).replace("2026-10-08T00:00:00Z","2026-10-08T01:00:00Z")
  fs.writeFileSync(store.paths.manifest,conflicting);fs.writeFileSync(store.paths.signature,sign(conflicting))
  assert.equal(freshRead(root).canActivate,true)
  assert.equal(fs.readFileSync(store.paths.manifest,"utf8"),encode(2))
  fs.writeFileSync(store.paths.manifest,encode(2).replace(/\n/gu,"\r\n"))
  assert.equal(freshRead(root).canActivate,true)
  assert.equal(fs.readFileSync(store.paths.manifest,"utf8"),encode(2).replace(/\n/gu,"\r\n"))
})

test("bounded descriptor reads reject a growing high-water file and a redirected manifest directory", async (t) => {
  const {createCodevalancheHarnessManifestStore}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?growth_setup")
  const root=path.join(scratch,crypto.randomUUID())
  const store=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",now:()=>clock},{publicKeyPem,
    fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(2)):encode(2))})
  await store.refresh()
  const target=fs.statSync(store.paths.highWater);let expanded=false,readBytes=0
  t.mock.module("node:fs",{namedExports:{...fs,readSync:(fd:number,buffer:Buffer,offset:number,length:number,position:number|null)=>{
    const stat=fs.fstatSync(fd),matches=stat.dev===target.dev&&stat.ino===target.ino
    if(matches&&!expanded){expanded=true;fs.appendFileSync(store.paths.highWater," ".repeat(6_001_513))}
    const count=fs.readSync(fd,buffer,offset,length,position);if(matches)readBytes+=count;return count
  }}})
  const {createCodevalancheHarnessManifestStore:readGrowing}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?growing_floor")
  const growing=readGrowing({stateRoot:root,appVersion:"0.2.9000",now:()=>clock},{publicKeyPem}).read()
  assert.equal(expanded,true)
  assert.equal(growing.canActivate,false)
  assert.equal(growing.errorCode,"harness_manifest_high_water_invalid")
  assert.ok(readBytes<=6_001_513,"one bounded read must not consume the whole growing file")
  const redirected=path.join(scratch,crypto.randomUUID());fs.mkdirSync(redirected)
  fs.symlinkSync(path.join(root,"harness-manifest"),path.join(redirected,"harness-manifest"),"junction")
  assert.equal(freshRead(redirected).errorCode,"harness_manifest_high_water_invalid")
})

test("a dangling high-water link is invalid state rather than an absent legacy floor", async () => {
  const {createCodevalancheHarnessManifestStore}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?dangling_floor")
  const root=path.join(scratch,crypto.randomUUID())
  const store=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",now:()=>clock},{publicKeyPem,
    fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(2)):encode(2))})
  await store.refresh()
  fs.renameSync(store.paths.highWater,path.join(root,"original-floor.json"))
  fs.symlinkSync(path.join(root,"missing-floor.json"),store.paths.highWater,"file")
  const reboot=freshRead(root)
  assert.equal(reboot.canActivate,false)
  assert.equal(reboot.errorCode,"harness_manifest_high_water_invalid")
  assert.equal(fs.lstatSync(store.paths.highWater).isSymbolicLink(),true)
})

test("raising the compiled minimum blocks the old floor but still accepts a newer signed revision", async () => {
  const {createCodevalancheHarnessManifestStore}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts?raised_minimum")
  const root=path.join(scratch,crypto.randomUUID())
  const old=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",now:()=>clock},{publicKeyPem,
    fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(1)):encode(1))})
  await old.refresh()
  const upgraded=createCodevalancheHarnessManifestStore({stateRoot:root,appVersion:"0.2.9000",minRevision:2,now:()=>clock},{publicKeyPem,
    fetchImpl:async url=>new Response(url.endsWith(".sig")?sign(encode(2)):encode(2))})
  assert.equal(upgraded.read().canActivate,false)
  const renewed=await upgraded.refresh({fresh:true})
  assert.equal(renewed.canActivate,true)
  assert.equal(renewed.manifest?.revision,2)
})
