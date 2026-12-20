import type { CodevalancheHarnessId } from "../ai/codevalancheHarnessRegistry.ts"
import type { CodevalancheDesktopFetchLike } from "./local-models/index.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

export const CODEVALANCHE_COMMAND_UI_TARGETS = ["model","permissions","effort","fast","diff","usage","history","new-task","fork","rename","archive","worktree","cwd","settings","plugins","apps","voice","copy","export","logout"] as const
export type CodevalancheHarnessCommandUiTarget = (typeof CODEVALANCHE_COMMAND_UI_TARGETS)[number]
export type CodevalancheHarnessCommandDelivery = {kind:"ui";target:CodevalancheHarnessCommandUiTarget}|{kind:"prompt";sourceId:string}|{kind:"native"}|{kind:"unsupported";reason:string}
export type CodevalancheDesktopHarnessCommand = {name:string;description:string|null;delivery?:CodevalancheHarnessCommandDelivery;provenance?:"codex-pinned"|"codex-custom-prompt"|"claude-native"|"codevalanche-local"}
/** The command list belongs to the CLI and the account, never to the model (R3, 10 Oct 2026): no model field keys it. */
export type CodevalancheDesktopHarnessCommandsInput = {workspaceRoot:string;driverId:string;harnessId:string;connectionId:string;modelConnectionId?:string|null;nativeAccountRef?:string|null;harnessVersion?:string|null}
export type CodevalancheHarnessCommandIdentity = {workspaceRoot:string;driverId:string;harnessId:string;connectionId:string;modelConnectionId:string|null;nativeAccountRef:string|null;requestedHarnessVersion:string|null;runtimeVersion:string|null;runtimeFingerprint:string|null}
export type CodevalancheDesktopHarnessCommands = {schema:"codevalanche.harness-commands@2";status:"ready"|"partial"|"unsupported"|"unavailable";harnessId:string;connectionId:string;identity:CodevalancheHarnessCommandIdentity;commands:CodevalancheDesktopHarnessCommand[];observedAt:string|null;limitations:string[];provenance:{kind:"codex-pinned"|"claude-native"|"codevalanche-local"|"none";source:string|null}}
export type CodevalancheHarnessCommandInvocation = {kind:"text"|"native"|"prompt";text:string}|{kind:"ui";target:CodevalancheHarnessCommandUiTarget;args:string}|{kind:"unsupported";reason:string}
/** Renderer-safe app controls; shared by lazy discovery, never labelled native. */
export const CODEVALANCHE_LOCAL_COMMANDS: readonly CodevalancheDesktopHarnessCommand[] = ["model","permissions","effort","fast","diff","new","cwd","settings"].map(name=>({name,description:`Codevalanche ${name} control`,provenance:"codevalanche-local",delivery:{kind:"ui",target:name==="new"?"new-task":name as CodevalancheHarnessCommandUiTarget}}))
/**
 * Who reads typed slash text. Claude Code, Gemini CLI and ZCode parse it
 * themselves (custom commands, MCP prompts, /init), so an unlisted name is
 * theirs to answer. Codex's protocol never interprets it (its TUI says
 * "Unrecognized command"), and neither does the DeepSeek harness's ACP: an
 * unlisted name there is refused in the composer, never sent to the model.
 */
const HARNESS_PARSES_TYPED_SLASH:Readonly<Record<CodevalancheHarnessId,boolean>>={"claude-code":true,"gemini-cli":true,zcode:true,codex:false,"deepseek-harness":false,grok:false,acp:false,opencode:false,pi:false,muse:false}
export function codevalancheHarnessParsesTypedSlash(harnessId:string):boolean {
  return Object.hasOwn(HARNESS_PARSES_TYPED_SLASH,harnessId)&&HARNESS_PARSES_TYPED_SLASH[harnessId as CodevalancheHarnessId]
}

export function codevalancheHarnessCommandIdentity(input:CodevalancheDesktopHarnessCommandsInput):CodevalancheHarnessCommandIdentity {
  return {workspaceRoot:input.workspaceRoot,driverId:input.driverId,harnessId:input.harnessId,connectionId:input.connectionId,modelConnectionId:input.modelConnectionId??null,nativeAccountRef:input.nativeAccountRef??null,requestedHarnessVersion:input.harnessVersion??null,runtimeVersion:null,runtimeFingerprint:null}
}
/** One folder, whatever its Windows spelling (separators, drive case, trailing slash). */
const codevalancheHarnessCommandWorkspaceKey=(value:string)=>{const key=value.replaceAll("\\","/").replace(/\/+$/u,"");return /^[a-z]:\//iu.test(key)?key.toLowerCase():key}
function isCodevalancheHarnessCommandIdentityCurrent(identity:CodevalancheHarnessCommandIdentity,input:CodevalancheDesktopHarnessCommandsInput):boolean {
  const expected=codevalancheHarnessCommandIdentity(input)
  return codevalancheHarnessCommandWorkspaceKey(identity.workspaceRoot)===codevalancheHarnessCommandWorkspaceKey(expected.workspaceRoot)&&["driverId","harnessId","connectionId","modelConnectionId","nativeAccountRef","requestedHarnessVersion"].every(key=>identity[key as keyof typeof identity]===expected[key as keyof typeof expected])
}
const object=(value:unknown):value is Record<string,unknown>=>Boolean(value&&typeof value==="object"&&!Array.isArray(value))
const closed=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).every(key=>keys.includes(key))&&keys.every(key=>Object.hasOwn(value,key))
function readCodevalancheHarnessCommandDelivery(value:unknown):CodevalancheHarnessCommandDelivery|null {
  if(!object(value))return null
  if(value.kind==="native"&&closed(value,["kind"]))return {kind:"native"}
  if(value.kind==="ui"&&closed(value,["kind","target"])&&CODEVALANCHE_COMMAND_UI_TARGETS.includes(value.target as CodevalancheHarnessCommandUiTarget))return {kind:"ui",target:value.target as CodevalancheHarnessCommandUiTarget}
  if(value.kind==="prompt"&&closed(value,["kind","sourceId"])&&typeof value.sourceId==="string"&&/^[a-f0-9]{64}$/u.test(value.sourceId))return {kind:"prompt",sourceId:value.sourceId}
  if(value.kind==="unsupported"&&closed(value,["kind","reason"])&&typeof value.reason==="string"&&value.reason.length>0)return {kind:"unsupported",reason:value.reason}
  return null
}
export function unavailableCodevalancheHarnessCommands(input:CodevalancheDesktopHarnessCommandsInput,reason="native-command-discovery-unavailable"):CodevalancheDesktopHarnessCommands {
  return {schema:"codevalanche.harness-commands@2",status:"unavailable",harnessId:input.harnessId,connectionId:input.connectionId,identity:codevalancheHarnessCommandIdentity(input),commands:[],observedAt:null,limitations:[reason],provenance:{kind:"none",source:null}}
}
/** The browser's own `fetch` throws "Illegal invocation" as a method of another object (`options.fetchImpl(...)`); the caller's catch made that a polite "unavailable". Call it bare. */
const callFetch=(fetchImpl:CodevalancheDesktopFetchLike,...args:Parameters<CodevalancheDesktopFetchLike>)=>fetchImpl(...args)
export async function fetchCodevalancheDesktopHarnessCommands(input:CodevalancheDesktopHarnessCommandsInput,options:{fetchImpl:CodevalancheDesktopFetchLike;signal?:AbortSignal}):Promise<CodevalancheDesktopHarnessCommands> {
  const query=new URLSearchParams({workspaceRoot:input.workspaceRoot,driverId:input.driverId,harnessId:input.harnessId,connectionId:input.connectionId})
  for(const key of ["modelConnectionId","nativeAccountRef","harnessVersion"] as const)if(input[key])query.set(key,input[key]!)
  try {
    const response=await callFetch(options.fetchImpl,`${codevalancheRoutePath("/api/codevalanche-desktop/harness-commands")}?${query}`,{cache:"no-store",signal:options.signal})
    if(!response.ok)return unavailableCodevalancheHarnessCommands(input,response.status!==undefined&&[400,401,403].includes(response.status)?"command-catalog-refused":"native-command-discovery-unavailable")
    let value:unknown;try{value=await response.json()}catch{return unavailableCodevalancheHarnessCommands(input,"command-catalog-invalid")}
    if(!object(value)||!closed(value,["schema","status","harnessId","connectionId","identity","commands","observedAt","limitations","provenance"])||value.schema!=="codevalanche.harness-commands@2"
      ||!["ready","partial","unsupported","unavailable"].includes(String(value.status))||value.harnessId!==input.harnessId||value.connectionId!==input.connectionId
      ||!object(value.identity)||!closed(value.identity,Object.keys(codevalancheHarnessCommandIdentity(input)))||!isCodevalancheHarnessCommandIdentityCurrent(value.identity as CodevalancheHarnessCommandIdentity,input)
      ||!object(value.provenance)||!closed(value.provenance,["kind","source"])||!["codex-pinned","claude-native","codevalanche-local","none"].includes(String(value.provenance.kind))
      ||!(value.identity.runtimeVersion===null||typeof value.identity.runtimeVersion==="string")||!(value.identity.runtimeFingerprint===null||(typeof value.identity.runtimeFingerprint==="string"&&/^[a-f0-9]{64}$/u.test(value.identity.runtimeFingerprint)))
      ||!(value.provenance.source===null||typeof value.provenance.source==="string")||!Array.isArray(value.commands)||value.commands.length>1000||!Array.isArray(value.limitations)||value.limitations.some(item=>typeof item!=="string")
      ||!(value.observedAt===null||typeof value.observedAt==="string")||(["ready","partial"].includes(String(value.status))&&!Number.isFinite(Date.parse(String(value.observedAt)))))return unavailableCodevalancheHarnessCommands(input,"command-catalog-invalid")
    for(const command of value.commands)if(!object(command)||Object.keys(command).some(key=>!["name","description","delivery","provenance"].includes(key))||typeof command.name!=="string"||Array.from(command.name).some(char=>char.charCodeAt(0)<=0x1f)||!/^[^\s/\\]{1,128}$/u.test(command.name)
      ||!(command.description===null||typeof command.description==="string")||!readCodevalancheHarnessCommandDelivery(command.delivery)||!["codex-pinned","codex-custom-prompt","claude-native","codevalanche-local"].includes(String(command.provenance)))return unavailableCodevalancheHarnessCommands(input,"command-catalog-invalid")
    if(new Set(value.commands.map(item=>item.name)).size!==value.commands.length)return unavailableCodevalancheHarnessCommands(input,"command-catalog-invalid")
    return value as unknown as CodevalancheDesktopHarnessCommands
  }catch{return unavailableCodevalancheHarnessCommands(input)}
}
const SLASH_TEXT=/^\/([^\s/\\]+)(?:\s+([\s\S]*))?$/u
/** Whether typed text is a command at all. Only command-shaped text ever needs a catalog. */
export const isCodevalancheHarnessSlashText=(text:string)=>SLASH_TEXT.test(text)
/**
 * Known controls never fall through to a model; prompt expansion is explicit.
 * A command is a "/" at the very start followed by a name without "/" or "\":
 * a leading space, or a path such as "/usr/bin/x", is ordinary text (the
 * Codex TUI's own rule, chat_composer.rs at rust-v0.156.1).
 */
export async function prepareCodevalancheDesktopHarnessCommandInvocation(input:CodevalancheDesktopHarnessCommandsInput,text:string,options:{fetchImpl:CodevalancheDesktopFetchLike;signal?:AbortSignal;catalog?:CodevalancheDesktopHarnessCommands}):Promise<CodevalancheHarnessCommandInvocation> {
  const match=SLASH_TEXT.exec(text)
  if(!match)return {kind:"text",text}
  const catalog=options.catalog??await fetchCodevalancheDesktopHarnessCommands(input,options)
  if(!isCodevalancheHarnessCommandIdentityCurrent(catalog.identity,input))return {kind:"unsupported",reason:"command-binding-changed"}
  const command=catalog.commands.find(row=>row.name===match[1])
  if(!command){
    const refused=catalog.limitations.find(reason=>reason==="command-catalog-invalid"||reason==="command-catalog-refused")
    if(codevalancheHarnessParsesTypedSlash(input.harnessId))return refused==="command-catalog-refused"?{kind:"unsupported",reason:refused}:{kind:"text",text}
    return catalog.status==="ready"||catalog.status==="partial"?{kind:"unsupported",reason:"unrecognized-command"}:{kind:"unsupported",reason:refused??"command-catalog-unavailable"}
  }
  const delivery=readCodevalancheHarnessCommandDelivery(command.delivery)
  if(!delivery||delivery.kind==="unsupported")return {kind:"unsupported",reason:delivery?.kind==="unsupported"?delivery.reason:"command-dispatch-unavailable"}
  if(delivery.kind==="ui")return match[2]?.trim()?{kind:"unsupported",reason:"command-arguments-require-native-adapter"}:{kind:"ui",target:delivery.target,args:match[2]??""}
  if(delivery.kind==="native")return input.harnessId==="codex"&&command.name==="compact"&&match[2]?.trim()?{kind:"unsupported",reason:"command-arguments-require-native-adapter"}:{kind:"native",text}
  try {
    const response=await callFetch(options.fetchImpl,codevalancheRoutePath("/api/codevalanche-desktop/harness-commands"),{method:"POST",cache:"no-store",signal:options.signal,headers:{"Content-Type":"application/json"},body:JSON.stringify({...input,command:command.name,sourceId:delivery.sourceId,arguments:match[2]??""})})
    const result=await response.json()
    if(response.ok&&object(result)&&result.kind==="prompt"&&typeof result.text==="string"&&object(result.identity)&&isCodevalancheHarnessCommandIdentityCurrent(result.identity as CodevalancheHarnessCommandIdentity,input))return {kind:"prompt",text:result.text}
    return {kind:"unsupported",reason:object(result)&&typeof result.error==="string"?result.error:"prompt-expansion-unavailable"}
  }catch{return {kind:"unsupported",reason:"prompt-expansion-unavailable"}}
}
