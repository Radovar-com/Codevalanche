import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { parseCodevalancheHarnessManifest, parseCodevalancheHarnessManifestTrustedKeys, verifyCodevalancheHarnessManifestSignatureWithTrustedKeys, CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"
import { CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO } from "../codevalanche-desktop-release-destination.mjs"
const args=process.argv.slice(2),repo=fileURLToPath(new URL("../..",import.meta.url))
const URL_SCRATCH_ROOT="C:/cvw/harness-update-scratch"
const URL_USAGE=`Usage: verify.mjs --url [--expect-revision N] (writes local probe state under ${URL_SCRATCH_ROOT}/verify-url-<uuid>; not a side-effect-free GET)`
if(args[0]==="--url"){
 // Not a side-effect-free GET (M-GH::GR-16): the probe runs the real store, which writes its accepted
 // pair and high-water under a fresh scratch directory. That directory is named in the output.
 // --expect-revision lets a publisher prove the pair it just uploaded is the pair clients now accept.
 const expectAt=args.indexOf("--expect-revision"),expectedRevision=expectAt<0?null:Number(args[expectAt+1])
 if(args.length!==(expectAt<0?1:3)||expectedRevision!==null&&(!Number.isSafeInteger(expectedRevision)||expectedRevision<1))throw Error(URL_USAGE)
 const {createCodevalancheHarnessManifestStore}=await import("../../tools/runtime-packs/codevalancheDesktopHarnessManifestStore.ts")
 const {createCodevalancheOutboundFetch}=await import("../../lib/runtime/codevalancheOutboundHttpClient.ts")
 const probeRoot=path.resolve(URL_SCRATCH_ROOT,`verify-url-${crypto.randomUUID()}`)
 const pkg=JSON.parse(fs.readFileSync(path.join(repo,"package.json"),"utf8"))
 // Strip valid SemVer build metadata (+6 in 1.1.83+6) before the store validates
 // the release and any channel suffix, as the native manifest reader does.
 if(typeof pkg.version!=="string"||pkg.version.length>128)throw Error("harness_manifest_version_invalid")
 const appVersion=pkg.version.replace(/\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/u,"")
 const store=createCodevalancheHarnessManifestStore({stateRoot:probeRoot,resourcesPath:path.join(repo,"desktop"),appVersion})
 const state=await store.refresh({fresh:true})
 if(!state.canActivate)throw Error(state.errorCode??"harness_manifest_unavailable")
 if(expectedRevision!==null&&state.manifest.revision!==expectedRevision)throw Error("harness_manifest_published_revision_mismatch")
 const response=await createCodevalancheOutboundFetch("remote_api")(`https://api.github.com/repos/${CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO}/releases/latest`,{method:"GET",headers:{Accept:"application/vnd.github+json","User-Agent":"codevalanche-harness-manifest-robot"},signal:AbortSignal.timeout(15000)})
 if(!response.ok)throw Error("harness_manifest_application_feed_unverified")
 const release=await response.json()
 if(typeof release.tag_name!=="string"||release.tag_name==="harness-manifest"||release.prerelease||release.draft)throw Error("harness_manifest_application_feed_changed")
 process.stdout.write(JSON.stringify({revision:state.manifest.revision,applicationLatest:release.tag_name,localStateRoot:probeRoot})+"\n")
}else{
 const schemaOnly=args[0]==="--schema-only",manifestPath=schemaOnly?args[1]:args[0],signaturePath=schemaOnly?null:args[1]
 if(!manifestPath||(!schemaOnly&&!signaturePath))throw Error(`Usage: verify.mjs --schema-only manifest.json | manifest.json signature.sig [--public-key public.pem] | --url [--expect-revision N] (--url writes local probe state under ${URL_SCRATCH_ROOT})`)
 const bytes=fs.readFileSync(manifestPath,"utf8"),result=parseCodevalancheHarnessManifest(bytes)
 if(!result.ok)throw Error(result.code)
 if(!schemaOnly){
  // Default: the trusted-key list the application ships. --public-key narrows to one PEM (tests, key checks).
  const keyArg=args.indexOf("--public-key")
  const trustedKeyPems=keyArg<0?parseCodevalancheHarnessManifestTrustedKeys(fs.readFileSync(path.join(repo,"desktop/runtime-packs",CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE),"utf8")).map(key=>key.publicKeyPem)
   :args[keyArg+1]?[fs.readFileSync(args[keyArg+1],"utf8")]:[]
  if(!verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(bytes,fs.readFileSync(signaturePath,"utf8"),trustedKeyPems))throw Error("harness_manifest_signature_invalid")
 }
 process.stdout.write(JSON.stringify({revision:result.manifest.revision,sha256:crypto.createHash("sha256").update(bytes).digest("hex"),schemaOnly,ignoredPackages:result.ignoredPackages})+"\n")
}
