import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { access, lstat, open, readFile } from "node:fs/promises"
import path from "node:path"

type Environment=Record<string,string|undefined>
const HASH=/^[0-9a-f]{64}$/u
const MANIFEST_KEYS=["schema","available","gitSha","sourceSha256","helperFile","helperSha256","evidenceClass","evidenceReceiptSha256","signatureStatus","signerSubjectSha256","signerThumbprintSha256","implementation","fallback"]

async function executableFile(candidate:string):Promise<boolean> {
  try {
    if(!(await lstat(/*turbopackIgnore: true*/candidate)).isFile())return false
    await access(/*turbopackIgnore: true*/candidate,process.platform==="win32"?constants.F_OK:constants.X_OK)
    return true
  }catch{return false}
}
async function helperHash(candidate:string):Promise<string> {
  const file=await open(/*turbopackIgnore: true*/candidate,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try{
    if(!(await file.stat()).isFile())throw new Error("turn_guardian_package_invalid")
    const hash=createHash("sha256"),buffer=Buffer.allocUnsafe(128*1024)
    for(;;){const {bytesRead:count}=await file.read(buffer,0,buffer.length,null);if(count===0)break;hash.update(buffer.subarray(0,count))}
    return hash.digest("hex")
  }finally{await file.close()}
}

/** The package producer's canonical @2 manifest receipts the exact installed helper bytes. */
async function resolvePackagedAgentTurnSupervisor(resources:string,platform:NodeJS.Platform=process.platform):Promise<string|null> {
  if(!path.isAbsolute(resources))return null
  const name=`codevalanche-process-supervisor${platform==="win32"?".exe":""}`
  const directory=path.join(resources,"runtime","process-supervisor")
  try{
    const manifestPath=path.join(directory,"creator-process-supervisor-package.json")
    const metadata=await lstat(/*turbopackIgnore: true*/manifestPath)
    if(!metadata.isFile()||metadata.size===0||metadata.size>64*1024)return null
    const bytes=await readFile(/*turbopackIgnore: true*/manifestPath)
    const manifest=JSON.parse(bytes.toString("utf8")) as Record<string,unknown>
    if(!manifest||Array.isArray(manifest)||JSON.stringify(Object.keys(manifest))!==JSON.stringify(MANIFEST_KEYS)
      ||!bytes.equals(Buffer.from(JSON.stringify(manifest)+"\n"))
      ||manifest.schema!=="codevalanche.process-supervisor.package@2"||manifest.available!==true
      ||typeof manifest.gitSha!=="string"||!/^[0-9a-f]{40}$/u.test(manifest.gitSha)
      ||manifest.helperFile!==name||manifest.implementation!=="native_rust"||manifest.fallback!==null
      ||!["sourceSha256","helperSha256","evidenceReceiptSha256"].every(key=>typeof manifest[key]==="string"&&HASH.test(manifest[key] as string))
      ||!["DEV_FRESH_BUILD",platform==="win32"?"CI_MSVC_CANDIDATE":"CI_UNIX_CANDIDATE"].includes(manifest.evidenceClass as string))return null
    if(manifest.signatureStatus==="unsigned_ci"){
      if(manifest.signerSubjectSha256!==null||manifest.signerThumbprintSha256!==null)return null
    }else if(platform!=="win32"||manifest.signatureStatus!=="valid"
      ||typeof manifest.signerSubjectSha256!=="string"||!HASH.test(manifest.signerSubjectSha256)
      ||typeof manifest.signerThumbprintSha256!=="string"||!HASH.test(manifest.signerThumbprintSha256))return null
    const helper=path.join(directory,name)
    return await executableFile(helper) && await helperHash(helper) === manifest.helperSha256 ? helper : null
  }catch{return null}
}

/** An installed app always uses its package; an explicit operator override stays explicit. */
export async function resolveAgentTurnSupervisorExecutable(env:Environment):Promise<string|null> {
  const override=env.CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE
  if(override)return path.isAbsolute(override)&&await executableFile(override)?override:null
  const resources=env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH
  if(resources)return resolvePackagedAgentTurnSupervisor(resources)
  const name=`codevalanche-process-supervisor${process.platform==="win32"?".exe":""}`
  const candidate=path.join(/*turbopackIgnore: true*/process.cwd(),"desktop","native","rust","target","release",name)
  try {
    await access(/*turbopackIgnore: true*/candidate)
    return candidate
  } catch { return null }
}
