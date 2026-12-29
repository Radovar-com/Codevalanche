"use client"
import { readBoardSaveReceipt } from "../../../lib/generated/contracts/workspace-routes/page-edit-replies.ts"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import {useEffect,useRef,useState} from "react"
import {newPageRequestId} from "@/lib/desktop/codevalanchePageRequestId.ts"
import { postStudioPage, readStudioPage } from "./codevalancheStudioPageRequests.ts"
import {boardIndex,readBoardDetail,readBoards,type StudioBoard} from "./studioBoard.ts"
import {mergeBoard} from "./studioBoardMerge.ts"

type Extra={duplicatePageId?:string;createPage?:{title:string;source:string};restoreVersion?:number}
export async function saveBoard(workspace:string,board:StudioBoard,extra:Extra={},requestId=newPageRequestId()){
  const response=await postStudioPage({action:"saveBoard",expectedWorkspaceId:workspace,
    board:boardIndex(board),requestId,...extra})
  const receipt = readBoardSaveReceipt(await pageResult(response), workspace, board.boardId, board.version, response.status)
  const saved = readBoards([receipt])[0]
  if (!saved || saved.frames.some(frame => !Number.isSafeInteger(frame.version) || frame.version < 1 || typeof frame.locked !== "boolean")
    || saved.notes.some(note => typeof note.id !== "string" || !note.id || !["note", "heading"].includes(note.kind))) throw Error()
  return saved
}

async function readBoard(workspace:string,id:string,signal?:AbortSignal){
  const response=await readStudioPage(workspace,new URLSearchParams({expectedWorkspaceId:workspace,boardId:id}),signal)
  const detail = readBoardDetail(await pageResult(response), workspace, id, response.status)
  if (!detail) throw Error()
  return detail
}
const conflicted=(cause:unknown)=>pageFailureKey(cause,"studio.artifacts.saveFailure")==="studio.artifacts.boardConflict"

type Issue=ReturnType<typeof pageFailureKey>
// The project read the request and said no, unlike an answer that never came.
const refused=(issue:Issue)=>issue!=="studio.artifacts.saveFailure"&&issue!=="studio.artifacts.clockUnavailable"
// The same write can only be refused again; one that waits for a draft to end can still go through.
const refusedForGood=(issue:Issue)=>refused(issue)&&issue!=="studio.artifacts.boardFrameDraft"

export function useStudioBoard(workspace:string,id:string,seed:StudioBoard|undefined,refresh:()=>void) {
  const [board,render]=useState(seed)
  const [versions,setVersions]=useState<number[]>([])
  type Write = { exclusive: boolean } & ({ phase: "saving" } | { phase: "failed" | "retrying"; issue: ReturnType<typeof pageFailureKey> })
  const [write,setWrite]=useState<Write | null>(null)
  const [readError,setReadError]=useState<Error | null>(null)
  const busy = write?.exclusive ?? false
  const writing = write?.phase === "saving" || write?.phase === "retrying"
  const error = write && write.phase !== "saving" ? write.issue
    : readError ? pageFailureKey(readError, "studio.artifacts.saveFailure") : null
  const current=useRef(seed),version=useRef(seed?.version??0)
  // The board as the project last answered it. Behind a merge it holds more than the edits still waiting.
  const server=useRef(seed)
  // A merge puts the project ahead of what is on screen until every waiting write is through.
  const rebased=useRef(false)
  const pending=useRef<Promise<unknown>>(Promise.resolve())
  const past=useRef<StudioBoard[]>([]),future=useRef<StudioBoard[]>([])
  const count=useRef(0)
  const failed=useRef<Array<() => Promise<StudioBoard>>>([])
  // The screen before the first write that failed: what a smaller board is compared with.
  const beforeFailed=useRef<StudioBoard | null>(null)
  const [reload,setReload]=useState(0)
  const fingerprint=seed?.frames.map(f=>f.pageId+":"+f.version).join()
  useEffect(()=>{
    const controller=new AbortController()
    const at=current.current
    void readBoard(workspace,id,controller.signal).then(({board:next,versions})=>{
      if(controller.signal.aborted||count.current||failed.current.length||at!==current.current||next.version<version.current)return
      // Deleting a page takes its frame away without a new board version. Older
      // steps still hold that frame, and the project refuses to save it back.
      const lost=current.current?.frames.some(old=>!next.frames.some(f=>f.pageId===old.pageId))
      if(lost||next.version>version.current){past.current=[];future.current=[]}
      version.current=next.version
      server.current=next
      render(current.current=next)
      setVersions(versions)
      setReadError(null)
    }).catch(cause=>{if(!controller.signal.aborted)setReadError(cause instanceof Error ? cause : new Error())})
    return ()=>controller.abort()
  },[workspace,id,seed?.version,fingerprint,reload])

  function change(next:StudioBoard,extra:Extra={},travel=false) {
    if(!current.current||busy)return
    const exclusive=!!(extra.duplicatePageId||extra.createPage||extra.restoreVersion)
    // An edit made while an earlier one waits for Retry waits in line behind it.
    // A board over the limit is made smaller here: the next edit holds the refused ones and goes in their place.
    const smaller=failed.current.length>0&&!exclusive&&!travel&&write?.phase==="failed"&&write.issue==="studio.artifacts.boardTooLarge"
    if(!smaller&&failed.current.length&&(exclusive||travel||(write&&write.phase!=="saving"&&refusedForGood(write.issue))))return
    if(!travel){past.current=[...past.current.slice(-49),current.current];future.current=[]}
    const from=smaller&&beforeFailed.current?beforeFailed.current:current.current
    if(smaller){failed.current=[];count.current=0;pending.current=Promise.resolve()}
    if(!exclusive)render(current.current=next)
    // A write whose answer was lost is sent again word for word, so the project can recognize it.
    let sent:{board:StudioBoard;requestId:string}|null=null
    count.current++
    setWrite({phase:"saving",exclusive})
    async function run(){
      let saved:StudioBoard|undefined
      for(let tries=0;!saved;tries++){
        sent??={requestId:newPageRequestId(),board:rebased.current&&server.current
          ?mergeBoard(from,next,server.current,newPageRequestId):{...next,version:version.current}}
        try{saved=await saveBoard(workspace,sent.board,extra,sent.requestId)}
        catch(cause){
          if(!conflicted(cause)||extra.restoreVersion)throw cause
          // Someone else saved this board first. Nothing of this write was kept: put it on theirs.
          sent=null
          if(tries===3)throw Error()
          const latest=await readBoard(workspace,id)
          server.current=latest.board
          version.current=latest.board.version
          rebased.current=true
          setVersions(latest.versions)
        }
      }
      version.current=saved.version
      server.current=saved
      setVersions(prev=>[...new Set([...prev,saved.version])].slice(-50))
      if(exclusive||current.current===next)render(current.current=saved)
      if(!--count.current){
        // Older steps do not hold what the other side added; going back to one would remove it.
        if(rebased.current){rebased.current=false;past.current=[];future.current=[]}
        setWrite(null);refresh()
      }
      return saved
    }
    const before=pending.current
    const task=before.then(run)
    pending.current=task
    void task.catch(cause=>{
      const issue=pageFailureKey(cause, "studio.artifacts.saveFailure")
      if(exclusive&&refused(issue)&&!failed.current.length){
        // Nothing on the board waits for a frame that was refused: say why and let the person go on.
        count.current--;pending.current=Promise.resolve()
        setWrite({phase:"failed",exclusive:false,issue})
        return
      }
      if(!failed.current.length)beforeFailed.current=from
      failed.current.push(run)
      setWrite(active=>active && {...active,phase:"failed",issue})
    })
    return task
  }
  function retry(){
    if(!failed.current.length){if(write?.phase === "failed")setWrite(null);setReload(n=>n+1);return}
    if(write?.phase !== "failed")return
    if(refusedForGood(write.issue)){
      // The same write can never be accepted: show the board as the project has it.
      failed.current=[];count.current=0;rebased.current=false;pending.current=Promise.resolve()
      past.current=[];future.current=[]
      setWrite(null);setReload(n=>n+1)
      return
    }
    setWrite({...write,phase:"retrying"})
    async function resume() {
      // Retire each accepted write immediately, even if a later request fails.
      while (failed.current.length) {
        await failed.current[0]()
        failed.current.shift()
      }
      setReadError(null)
    }
    pending.current=resume()
    void pending.current.catch(cause=>setWrite({...write,phase:"failed",issue:pageFailureKey(cause, "studio.artifacts.saveFailure")}))
  }
  function undo(redo=false){
    if(busy||failed.current.length||!current.current)return
    const next=(redo?future:past).current.pop()
    if(!next)return
    ;(redo?past:future).current.push(current.current)
    change(next,{},true)
  }
  return {board,versions,busy,writing,change,undo,error,retry,canUndo:!!past.current.length,canRedo:!!future.current.length,
    flush:async()=>{await pending.current;return version.current},reload:()=>setReload(n=>n+1)}
}
