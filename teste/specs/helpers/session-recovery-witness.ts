import {writeFile} from 'node:fs/promises'
import type {Page,Response,TestInfo} from '@playwright/test'
import type {InstalledApp} from '../../lib/installed-app'
import {assertPlainPath} from '../../lib/report-files.mjs'

const BASE='/api/codevalanche-desktop/session-recovery'
const MAX_RESPONSES=96, MAX_BODY=65_536, MAX_TOTAL_BODY=524_288
const BINDING='__playlistSessionRecoveryWitness'
const boards=['projects','conversations','open','missions','automations','none','unreadable']
const states=['loaded','recovered','empty','corrupt','saved','failed','stale','conflict']
const statuses=['idle','queued','running','waiting_approval','interrupted','finished','completed','failed','cancelled','external_diff_decided']
type Expected={id:string;conversationId:string}
type Receipt=Record<string,string|number|boolean|null>
const member=(value:unknown,allowed:readonly string[])=>typeof value==='string'&&allowed.includes(value)?value:null
const revision=(value:unknown)=>Number.isSafeInteger(value)&&Number(value)>=0?Number(value):null
const matches=(value:unknown,expected:string)=>typeof value==='string'?value===expected:null

/** The full body is transient: only this fixed projection may reach evidence. */
function project(body:any,route:string,status:number,page:number,expected:Expected):Receipt {
 const snapshot=body?.load?.snapshot, session=body?.plan?.session
 const value=route==='recovery'?session:body?.stored
 return {page,route,status,configured:typeof body?.configured==='boolean'?body.configured:null,
  state:member(route==='recovery'?body?.load?.state:body?.state,states),source:member(body?.load?.source,['current','previous']),
  revision:revision(route==='recovery'?snapshot?.revision:body?.revision??body?.stored?.revision),
  projectMatchesExpected:matches(value?.project?.workspaceId,expected.id),conversationMatchesExpected:matches(value?.conversationId,expected.conversationId),
  runPointerPresent:route==='recovery'?typeof snapshot?.run?.runId==='string':null,
  runStatus:member(body?.plan?.run?.status,statuses)}
}

function installWindowWitness(input:{expected:Expected;binding:string}) {
 const root=window as unknown as Record<string,any>
 if(root.__playlistSessionRecoveryWitnessInstalled)return
 root.__playlistSessionRecoveryWitnessInstalled=true
 const collect=(phase:'document_initial'|'pagehide')=>{
  let board='none',boardProjectMatchesExpected=false
  try {const value=JSON.parse(sessionStorage.getItem('codevalanche-studio:home-boards:v1')??'null');board=['projects','conversations','open','missions','automations'].includes(value?.board)?value.board:'none';boardProjectMatchesExpected=value?.projectId===input.expected.id}catch{board='unreadable'}
  const receipt={phase,board,boardProjectMatchesExpected,routeWorkspaceMatchesExpected:new URLSearchParams(location.search).get('workspaceId')===input.expected.id}
  try {Promise.resolve(root[input.binding](receipt)).catch(()=>{})}catch{/* A departing page cannot change the test result. */}
 }
 collect('document_initial');window.addEventListener('pagehide',()=>collect('pagehide'))
}

/** Observes existing traffic only. Every failure in evidence handling leaves the original error intact. */
export async function withSessionRecoveryWitness<T>(app:Pick<InstalledApp,'page'|'events'>,expectedInput:Expected,info:Pick<TestInfo,'outputPath'|'attach'> & {annotations?:Array<{type:string;description?:string}>},body:()=>Promise<T>):Promise<T> {
 const expected={id:expectedInput.id,conversationId:expectedInput.conversationId}
 const responses:Receipt[]=[],windowReceipts:Receipt[]=[],pending=new Set<Promise<void>>()
 const pages=new Map<Page,(response:Response)=>void>()
 let closed=false,truncated=false,partial=false,totalBytes=0,sequence=0,setupFailed=false
 const observe=async(page:Page)=>{
  if(closed||pages.has(page))return
  const pageNumber=++sequence
  let origin:string
  try {origin=new URL(page.url()).origin}catch{setupFailed=true;return}
  const listener=(response:Response)=>{
   if(closed)return
   let route:string
   try {const url=new URL(response.url());if(url.origin!==origin||url.search||url.hash)return
    const method=response.request().method();if(url.pathname===BASE&&method==='GET')route='recovery';else if(url.pathname===BASE+'/snapshot'&&method==='PUT')route='snapshot';else return
   }catch{return}
   if(responses.length>=MAX_RESPONSES){truncated=true;return}
   const status=response.status();if(!Number.isInteger(status)||status<100||status>599)return
   const receipt:Receipt={page:pageNumber,route,status,read:'pending'};responses.push(receipt)
   if(route==='snapshot') {
    receipt.requestProjectMatchesExpected=null;receipt.requestConversationMatchesExpected=null;receipt.requestRunPointerPresent=null
    try {const text=response.request().postData();if(text!==null&&Buffer.byteLength(text,'utf8')<=MAX_BODY){const value=JSON.parse(text);receipt.requestProjectMatchesExpected=matches(value?.project?.workspaceId,expected.id);receipt.requestConversationMatchesExpected=matches(value?.conversationId,expected.conversationId);receipt.requestRunPointerPresent=typeof value?.run?.runId==='string'}}catch{/* Unknown request identity remains null. */}
   }
   let task:Promise<void>
   task=(async()=>{
    try {
     const header=await response.headerValue('content-length');if(closed)return
     if(header===null||!/^\d{1,8}$/.test(header)){receipt.read='body_length_unknown';return}
     const length=Number(header);if(length>MAX_BODY||totalBytes+length>MAX_TOTAL_BODY){receipt.read='body_too_large';truncated=true;return}
     totalBytes+=length
     const bytes=await response.body();if(closed)return
     if(bytes.length>MAX_BODY||bytes.length!==length){receipt.read='body_length_refused';partial=true;return}
     const value=JSON.parse(bytes.toString('utf8'));Object.assign(receipt,project(value,route,status,pageNumber,expected));receipt.read='projected'
    }catch{if(!closed){receipt.read='body_unavailable';partial=true}}
   })().finally(()=>pending.delete(task));pending.add(task)
  }
  pages.set(page,listener);page.on('response',listener)
  try {
   await page.exposeBinding(BINDING,(source,value:any)=>{
    if(closed||source.page!==page||source.frame!==page.mainFrame())return
    if(windowReceipts.length>=96){truncated=true;return}
    if(!['document_initial','pagehide'].includes(value?.phase)||!boards.includes(value?.board))return
    windowReceipts.push({page:pageNumber,phase:value.phase,board:value.board,boardProjectMatchesExpected:value.boardProjectMatchesExpected===true,routeWorkspaceMatchesExpected:value.routeWorkspaceMatchesExpected===true})
   })
   const input={expected,binding:BINDING};await page.addInitScript(installWindowWitness,input);await page.evaluate(installWindowWitness,input)
  }catch{setupFailed=true}
 }
 const onPage=(page:Page)=>observe(page).catch(()=>{setupFailed=true})
 app.events.on('page',onPage)
 try {await observe(app.page)}catch{setupFailed=true}
 const dispose=()=>{closed=true;app.events.off('page',onPage);for(const[page,listener]of pages)page.off('response',listener)}
 try {return await body()}catch(original){
  let outerTimer:ReturnType<typeof setTimeout>|undefined,readTimer:ReturnType<typeof setTimeout>|undefined,expired=false
  const warning=()=>info.annotations?.push({type:'warning',description:'Session recovery witness unavailable or incomplete.'})
  const capture=async()=>{
   await Promise.race([Promise.allSettled([...pending]),new Promise<void>(resolve=>{readTimer=setTimeout(resolve,1000)})]);clearTimeout(readTimer)
   partial ||= pending.size>0||setupFailed;dispose()
   for(const value of responses)if(value.read==='pending')value.read='body_unavailable'
   const file=info.outputPath('session-recovery-witness.json');await assertPlainPath(file);if(expired)return
   await writeFile(file,JSON.stringify({schema:'playlist.session-recovery-witness.v1',partial,truncated,responses,window:windowReceipts},null,2)+'\n',{flag:'wx'})
   if(!expired)await info.attach('Session recovery witness',{path:file,contentType:'application/json'})
  }
  try {await Promise.race([capture(),new Promise<void>(resolve=>{outerTimer=setTimeout(()=>{expired=true;warning();resolve()},2000)})])}catch{warning()}finally{clearTimeout(outerTimer);clearTimeout(readTimer)}
  throw original
 }finally{dispose()}
}
