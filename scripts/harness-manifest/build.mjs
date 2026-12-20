import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { parseCodevalancheHarnessManifest } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"
import { listCodevalancheRuntimePackSources } from "../../lib/ai/runtimePackRegistry.ts"
const repo=fileURLToPath(new URL("../..",import.meta.url)),args=process.argv.slice(2)
const allowed=new Set(["--revision","--generated-at","--expires-at","--out","--npm-pins","--codex-pack","--min-app-version"])
const options={}
for(let i=0;i<args.length;i+=2){if(!allowed.has(args[i])||!args[i+1]||Object.hasOwn(options,args[i]))throw Error("harness_manifest_build_arguments_invalid");options[args[i]]=args[i+1]}
for(const key of ["--revision","--generated-at","--expires-at","--out"])if(!options[key])throw Error(`Required: ${key}`)
const npmPins=JSON.parse(fs.readFileSync(options["--npm-pins"]??path.join(repo,"desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json"),"utf8"))
let codexPack
if(options["--codex-pack"])codexPack=JSON.parse(fs.readFileSync(options["--codex-pack"],"utf8"))
else{
 const source=listCodevalancheRuntimePackSources().find(x=>x.packId==="codex-cli-win32-x64")
 const descriptor=fs.readFileSync(path.join(repo,"desktop/runtime-packs",source.descriptorFile),"utf8"),parsed=JSON.parse(descriptor)
 codexPack={cliVersion:parsed.engineVersion,descriptor,descriptorSha256:crypto.createHash("sha256").update(descriptor).digest("hex"),executableSha256:parsed.payload.find(x=>x.file===parsed.entrypoint).sha256,archive:{sizeBytes:source.archive.sizeBytes,sha256:source.archive.sha256,sha512:source.archive.sha512},publisher:{version:source.publisher.version,npmSignature:source.publisher.npmSignature,thumbprintSha256:source.publisher.thumbprintSha256}}
 if(codexPack.descriptorSha256!==source.descriptorSha256)throw Error("harness_manifest_bundled_descriptor_drift")
}
if(options["--min-app-version"])codexPack.minAppVersion=options["--min-app-version"]
const bytes=JSON.stringify({schema:"codevalanche.harness-manifest@1",revision:Number(options["--revision"]),generatedAt:options["--generated-at"],expiresAt:options["--expires-at"],channel:"recommended",npmPins,codexPack},null,2)+"\n"
const result=parseCodevalancheHarnessManifest(bytes)
if(!result.ok)throw Error(result.code)
const out=path.resolve(options["--out"]);fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,bytes)
process.stdout.write(JSON.stringify({out,revision:result.manifest.revision,sha256:crypto.createHash("sha256").update(bytes).digest("hex")})+"\n")
