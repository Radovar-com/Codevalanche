"use client"
import { pageFailureKey, pageResult } from "./codevalancheStudioPageFailures.ts"
import {useEffect,useRef,useState} from "react"
import {newPageRequestId} from "@/lib/desktop/codevalanchePageRequestId.ts"
import { postStudioPage, readStudioPage } from "./codevalancheStudioPageRequests.ts"
import {boardIndex,readBoards,type StudioBoard} from "./studioBoard.ts"

type Extra={duplicatePageId?:string;createPage?:{title:string;source:string};restoreVersion?:number}
export async function saveBoard(workspace:string,board:StudioBoard,extra:Extra={},requestId=newPageRequestId()){
  const response=await postStudioPage({action:"saveBoard",expectedWorkspaceId:workspace,
    board:boardIndex(board),requestId,...extra})
  const result=await pageResult(response),saved=readBoards([result.board])[0]
  if(result.workspaceId!==workspace||!saved||(board.boardId&&board.boardId!==saved.boardId))throw Error()
  return saved
}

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
  const pending=useRef<Promise<unknown>>(Promise.resolve())
  const past=useRef<StudioBoard[]>([]),future=useRef<StudioBoard[]>([])
  const count=useRef(0)
  const failed=useRef<Array<() => Promise<StudioBoard>>>([])
  const [reload,setReload]=useState(0)
  const fingerprint=seed?.frames.map(f=>f.pageId+":"+f.version).join()
  useEffect(()=>{
    const controller=new AbortController()
    const query=new URLSearchParams({expectedWorkspaceId:workspace,boardId:id})
    const at=current.current
    void readStudioPage(workspace, query, controller.signal).then(async response=>{
      const data=await pageResult(response)
      const next=readBoards([data.board])[0]
      if(data.workspaceId!==workspace||next?.boardId!==id)throw Error()
      if(controller.signal.aborted||count.current||failed.current.length||at!==current.current||next.version<version.current)return
      if(next.version>version.current){past.current=[];future.current=[]}
      version.current=next.version
      render(current.current=next)
      setVersions(Array.isArray(data.versions)?data.versions.filter(Number.isSafeInteger):[])
      setReadError(null)
    }).catch(cause=>{if(!controller.signal.aborted)setReadError(cause instanceof Error ? cause : new Error())})
    return ()=>controller.abort()
  },[workspace,id,seed?.version,fingerprint,reload])

  function change(next:StudioBoard,extra:Extra={},travel=false) {
    if(!current.current||busy||failed.current.length)return
    if(!travel){past.current=[...past.current.slice(-49),current.current];future.current=[]}
    const exclusive=!!(extra.duplicatePageId||extra.createPage||extra.restoreVersion)
    if(!exclusive)render(current.current=next)
    const requestId=newPageRequestId()
    count.current++
    setWrite({phase:"saving",exclusive})
    async function run(){
      const saved=await saveBoard(workspace,{...next,version:version.current},extra,requestId)
      version.current=saved.version
      setVersions(prev=>[...new Set([...prev,saved.version])].slice(-50))
      if(exclusive||current.current===next)render(current.current=saved)
      if(!--count.current){setWrite(null);refresh()}
      return saved
    }
    const before=pending.current
    const task=before.then(run)
    pending.current=task
    void task.catch(cause=>{
      failed.current.push(run)
      setWrite(active=>active && {...active,phase:"failed",issue:pageFailureKey(cause, "studio.artifacts.saveFailure")})
    })
    return task
  }
  function retry(){
    if(!failed.current.length){setReload(n=>n+1);return}
    if(write?.phase !== "failed")return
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
