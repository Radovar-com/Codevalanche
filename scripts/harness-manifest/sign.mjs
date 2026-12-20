import fs from "node:fs"
import crypto from "node:crypto"
import { parseCodevalancheHarnessManifest, CODEVALANCHE_HARNESS_MANIFEST_DOMAIN, normalizeCodevalancheHarnessManifestBytes } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"
const [manifestPath,signaturePath]=process.argv.slice(2)
if(!manifestPath||!signaturePath||process.argv.length!==4)throw Error("Usage: sign.mjs manifest.json manifest.json.sig")
const configured=process.env.CODEVALANCHE_HARNESS_MANIFEST_SIGNING_PRIVATE_KEY
if(!configured)throw Error("harness_manifest_signing_key_required")
const key=crypto.createPrivateKey(readSigningKey(configured.trim()))
/** The key's PEM text, its body pasted without the BEGIN/END lines, or a path to the PEM file on this machine. */
function readSigningKey(value){
 if(value.includes("-----BEGIN"))return value
 const body=value.replace(/\s+/gu,"")
 if(body.length>=60&&/^[A-Za-z0-9+/]+={0,2}$/u.test(body))return{key:Buffer.from(body,"base64"),format:"der",type:"pkcs8"}
 if(fs.existsSync(value))return fs.readFileSync(value,"utf8")
 // The value itself is never echoed: it may be the key.
 throw Error("harness_manifest_signing_key_unreadable: the secret must hold the private key's PEM text (the whole file, BEGIN/END lines included), not a path to a file on another machine")
}
if(key.asymmetricKeyType!=="ed25519")throw Error("harness_manifest_signing_key_invalid")
const bytes=fs.readFileSync(manifestPath,"utf8"),result=parseCodevalancheHarnessManifest(bytes)
if(!result.ok)throw Error(result.code)
const signature=crypto.sign(null,Buffer.from(CODEVALANCHE_HARNESS_MANIFEST_DOMAIN+normalizeCodevalancheHarnessManifestBytes(bytes)),key).toString("base64")
fs.writeFileSync(signaturePath,signature+"\n")
process.stdout.write(JSON.stringify({signaturePath,revision:result.manifest.revision})+"\n")
