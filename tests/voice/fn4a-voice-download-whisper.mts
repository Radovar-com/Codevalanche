/** Public pinned test dependencies only; never searches a product install. */
import {createHash} from "node:crypto"
import {mkdir,open,readFile,readdir,stat,writeFile} from "node:fs/promises"
import {execFileSync} from "node:child_process"
import path from "node:path"
import {CODEVALANCHE_VOICE_MODEL_VARIANTS} from "../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
const root=path.resolve("scratchpad/fn4a-whisper-test")
await mkdir(root,{recursive:true})
const digest=async(file:string)=>{const handle=await open(file,"r");const hash=createHash("sha256");try{for await(const chunk of handle.createReadStream())hash.update(chunk)}finally{await handle.close().catch(()=>{})}return hash.digest("hex")}
async function download(url:string,file:string,bytes:number,sha:string){
  try{if((await stat(file)).size===bytes&&await digest(file)===sha)return}catch{}
  const response=await fetch(url,{signal:AbortSignal.timeout(600_000)})
  if(!response.ok||!response.body)throw new Error(`download failed ${response.status}`)
  const handle=await open(file,"w");const hash=createHash("sha256");let count=0
  try{for await(const chunk of response.body){count+=chunk.byteLength;if(count>bytes)throw new Error("oversized pinned test artifact");hash.update(chunk);await handle.writeFile(chunk)}}finally{await handle.close()}
  if(count!==bytes||hash.digest("hex")!==sha)throw new Error("pinned test artifact SHA256/length mismatch")
  console.log(JSON.stringify({verified:true,file,bytes,sha256:sha,url}))
}
const zip=path.join(root,"whisper-bin-x64-v1.9.2.zip")
await download("https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip",zip,8194445,"49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a")
const destination=path.join(root,"cpu")
await mkdir(destination,{recursive:true})
const tar="C:/Windows/System32/tar.exe"
const entries=execFileSync(tar,["-tf",zip],{encoding:"utf8"}).trim().split(/\r?\n/)
if(entries.some(entry=>entry.startsWith("/")||/^[A-Za-z]:/.test(entry)||entry.replaceAll("\\","/").split("/").includes("..")))throw new Error("unsafe test archive entry")
execFileSync(tar,["-xf",zip,"-C",destination],{windowsHide:true})
async function find(directory:string,name:string):Promise<string|null>{for(const entry of await readdir(directory,{withFileTypes:true})){if(entry.isSymbolicLink())throw new Error("test runtime symlink rejected");const file=path.join(directory,entry.name);if(entry.isFile()&&entry.name===name)return file;if(entry.isDirectory()){const found=await find(file,name);if(found)return found}}return null}
const executable=await find(destination,"whisper-server.exe")
if(!executable)throw new Error("official archive has no whisper-server.exe")
const descriptor=JSON.parse(await readFile("desktop/runtime-packs/whisper-cpp-v192.codevalanche-runtime-pack.json","utf8"))
const files=[]
for(const item of descriptor.payload.filter((item:{file:string})=>item.file.endsWith(".dll")||item.file==="whisper-server.exe")){
  const file=await find(destination,item.file)
  if(!file||(await stat(file)).size!==item.sizeBytes||await digest(file)!==item.sha256)throw new Error(`official runtime differs from pinned CPU descriptor: ${item.file}`)
  files.push({...item,path:file})
}
const model=CODEVALANCHE_VOICE_MODEL_VARIANTS.find(model=>model.id==="whisper-large-v3-turbo-q5")!
const modelPath=path.join(root,model.file)
await download(`https://huggingface.co/${model.repo}/resolve/main/${model.file}`,modelPath,model.sizeBytes,model.sha256!)
const receipt={engine:"official CPU whisper.cpp v1.9.2",commit:"306c88f4d1286aec1bf96e544632897886af5501",zipSha256:"49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a",executable,files,model:{path:modelPath,bytes:model.sizeBytes,sha256:model.sha256}}
await writeFile(path.join(root,"receipt.json"),JSON.stringify(receipt,null,2))
console.log(JSON.stringify(receipt))
