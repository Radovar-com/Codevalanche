import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import { test } from "node:test"
import { acceptCodevalancheHarnessManifest, parseCodevalancheHarnessManifest, verifyCodevalancheHarnessManifestSignature, CODEVALANCHE_HARNESS_MANIFEST_DOMAIN } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"

const pins = JSON.parse(fs.readFileSync(new URL("../../desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json", import.meta.url), "utf8"))
const now = Date.parse("2026-10-09T00:00:00Z")
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString()
const fixture = (revision=1) => ({ schema: "codevalanche.harness-manifest@1", revision, generatedAt:"2026-10-08T00:00:00Z", expiresAt:"2026-12-07T00:00:00Z", channel:"recommended", npmPins: structuredClone(pins) })
const encode = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
const signature = (bytes: string, domain=true) => crypto.sign(null, Buffer.from((domain ? CODEVALANCHE_HARNESS_MANIFEST_DOMAIN : "") + bytes.replace(/\r\n/g, "\n")), privateKey).toString("base64")
const accept = (value: unknown, previous?: { bytes:string; signature:string }, patch={}) => { const bytes=encode(value); return acceptCodevalancheHarnessManifest(previous ?? null, {bytes, signature:signature(bytes)}, {now, appVersion:"0.2.8900", minRevision:1, publicKeyPem:publicPem, ...patch}) }

test("signature requires separate domain, exact content and correct key", () => {
 const bytes=encode(fixture())
 assert.equal(verifyCodevalancheHarnessManifestSignature(bytes,signature(bytes),publicPem),true)
 assert.equal(verifyCodevalancheHarnessManifestSignature(bytes,signature(bytes,false),publicPem),false)
 assert.equal(verifyCodevalancheHarnessManifestSignature(bytes+" ",signature(bytes),publicPem),false)
 assert.equal(verifyCodevalancheHarnessManifestSignature(bytes,signature(bytes),crypto.generateKeyPairSync("ed25519").publicKey.export({type:"spki",format:"pem"}).toString()),false)
 assert.equal(verifyCodevalancheHarnessManifestSignature(bytes.replace(/\n/g,"\r\n"),signature(bytes),publicPem),true)
})
test("a manifest signed by any listed key verifies and a key outside the list is refused", () => {
 const robot=crypto.generateKeyPairSync("ed25519"),unlisted=crypto.generateKeyPairSync("ed25519")
 const trustedKeyPems=[publicPem,robot.publicKey.export({type:"spki",format:"pem"}).toString()]
 const bytes=encode(fixture()),signedBy=(key:crypto.KeyObject)=>crypto.sign(null,Buffer.from(CODEVALANCHE_HARNESS_MANIFEST_DOMAIN+bytes),key).toString("base64")
 const options={now,appVersion:"0.2.8900",minRevision:1,trustedKeyPems}
 assert.equal(acceptCodevalancheHarnessManifest(null,{bytes,signature:signedBy(privateKey)},options).ok,true,"the owner key")
 assert.equal(acceptCodevalancheHarnessManifest(null,{bytes,signature:signedBy(robot.privateKey)},options).ok,true,"the second listed key")
 assert.equal(acceptCodevalancheHarnessManifest(null,{bytes,signature:signedBy(unlisted.privateKey)},options).code,"harness_manifest_signature_invalid")
 assert.equal(acceptCodevalancheHarnessManifest(null,{bytes,signature:signedBy(robot.privateKey)},{...options,trustedKeyPems:[]}).code,"harness_manifest_signature_invalid","an empty list trusts nothing")
})
test("acceptance preserves equal identical revision, rejects replacement and rollback", () => {
 const value=fixture(2), bytes=encode(value), previous={bytes,signature:signature(bytes)}
 assert.equal(accept(value,previous).ok,true)
 assert.equal(accept({...value,generatedAt:"2026-10-08T01:00:00Z"},previous).code,"harness_manifest_revision_conflict")
 assert.equal(accept(fixture(1),previous).code,"harness_manifest_revision_rollback")
 assert.equal(accept(fixture(1),undefined,{minRevision:2}).code,"harness_manifest_revision_rollback")
})
test("time and app requirements never authorize expired or incompatible entries", () => {
 assert.equal(accept({...fixture(),expiresAt:"2026-10-08T23:59:59Z"}).code,"harness_manifest_expired")
 assert.equal(accept({...fixture(),generatedAt:"2026-10-10T00:00:01Z"}).code,"harness_manifest_future")
 const value=fixture();value.npmPins.packages[1].minAppVersion="0.2.9000"
 const result=accept(value);assert.equal(result.ok,true)
 assert.equal(result.eligibility?.["@google/gemini-cli"].code,"harness_manifest_app_too_old")
 assert.equal(result.eligibility?.["@moonshot-ai/kimi-code"].code,null)
})
// Owner 20 Oct 2026: simple numbering from 1.0.0. The packaged app reports
// `<x.y.z>-<channel>-<sha>`; its release number meets the floor, so a 1.0.0
// floor admits the 1.0.0 app and the old commit-count builds stay below it.
test("an app floor compares the release number, never the build label or the old commit count", () => {
 const value=fixture();value.npmPins.packages[1].minAppVersion="1.0.0"
 for(const appVersion of ["1.0.0","1.0.0-stable-0123456789ab","1.0.0-dev-0123456789ab","1.0.1-stable-0123456789ab"]) assert.equal(accept(value,undefined,{appVersion}).eligibility?.["@google/gemini-cli"].code,null,appVersion)
 for(const appVersion of ["0.2.10026","0.2.10026-dev-0123456789ab","0.2.99999"]) assert.equal(accept(value,undefined,{appVersion}).eligibility?.["@google/gemini-cli"].code,"harness_manifest_app_too_old",appVersion)
})
test("strict schema, pins, duplicates and unknown packages", () => {
 assert.equal(parseCodevalancheHarnessManifest(encode({...fixture(),extra:true})).ok,false)
 for(const patch of [{version:"latest"},{integrity:"sha512-nope"},{minAppVersion:"banana"},{extra:true}]) {const value=fixture();Object.assign(value.npmPins.packages[1],patch);assert.equal(parseCodevalancheHarnessManifest(encode(value)).ok,false)}
 const duplicate=fixture();duplicate.npmPins.packages.push(duplicate.npmPins.packages[1]);assert.equal(parseCodevalancheHarnessManifest(encode(duplicate)).ok,false)
 const value=fixture();value.npmPins.packages.push({packageName:"@future/new-cli",version:"1.0.0",integrity:pins.packages[1].integrity,qualification:"Future"}); const result=accept(value)
 assert.equal(result.ok,true);assert.deepEqual(result.ignoredPackages,["@future/new-cli"]);assert.equal(result.manifest?.npmPins.packages.length,3)
})
test("Codex descriptor is pinned to provider constants and exact entrypoint content", async () => {
 const {listCodevalancheRuntimePackSources}=await import("../../lib/ai/runtimePackRegistry.ts")
 const source=listCodevalancheRuntimePackSources().find(x=>x.packId==="codex-cli-win32-x64")!
 const descriptor=fs.readFileSync(new URL(`../../desktop/runtime-packs/${source.descriptorFile}`,import.meta.url),"utf8")
 const parsed=JSON.parse(descriptor)
 const codexPack={cliVersion:parsed.engineVersion,descriptor,descriptorSha256:source.descriptorSha256,executableSha256:parsed.payload.find((x:{file:string})=>x.file===parsed.entrypoint).sha256,archive:{sizeBytes:source.archive.sizeBytes,sha256:source.archive.sha256,sha512:source.archive.sha512},publisher:{version:source.publisher.version,npmSignature:source.publisher.npmSignature,thumbprintSha256:source.publisher.thumbprintSha256}}
 assert.equal(accept({...fixture(),codexPack}).ok,true)
 for(const patch of [{executableSha256:"a".repeat(64)},{descriptorSha256:"a".repeat(64)},{archive:{...codexPack.archive,url:"https://attacker.invalid"}},{publisher:{...codexPack.publisher,npmKeyId:"other"}},{archive:{...codexPack.archive,sizeBytes:400000001}}]) assert.equal(accept({...fixture(),codexPack:{...codexPack,...patch}}).ok,false)
 for(const patch of [{entrypoint:"../bad.exe"},{engine:"Other"},{operations:["chat"]}]) {const changed=encode({...parsed,...patch});assert.equal(accept({...fixture(),codexPack:{...codexPack,descriptor:changed,descriptorSha256:crypto.createHash("sha256").update(changed).digest("hex")}}).ok,false)}
})
