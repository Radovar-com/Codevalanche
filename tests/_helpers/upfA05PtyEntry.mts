export const A05_PTY_STUBS = {
  "app/studio/_components/codevalancheStudioCliSignInTerminal": `
    exports.subscribeCodevalancheStudioCliSignInTerminalRequests=()=>()=>{};
    exports.takeCodevalancheStudioCliSignInTerminalRequest=()=>null;
    exports.watchCodevalancheStudioCliSignIn=()=>({end(){}});
    exports.reportCodevalancheStudioCliSignInTerminalFailure=()=>{};
  `,
}
export function ptyEntry(options: { ids?: string[]; pendingList?: boolean; pendingReplay?: boolean; replayEntryBytes?: number; refuseWriteAfter?: number; throwWrite?: boolean; exitAfterWrite?: boolean; switchAfterWrite?: boolean; pendingPlan?: boolean; conversation?: { workspaceId: string; conversationId: string | null; conversations?: { id: string }[] } } = {}) {
  return `
    import React from "react"; import {createRoot} from "react-dom/client"; import {flushSync} from "react-dom";
    import {useCodevalancheStudioPtySessions} from "@/app/studio/_components/useCodevalancheStudioPtySessions";
    import {isCodevalancheDesktopHostPtyWriteRequest as validWrite} from "@/lib/desktop/host-contract/codevalancheDesktopHostPtySchemas";
    import {createCodevalancheDesktopPtyReplayLog,appendCodevalancheDesktopPtyReplayLog,resolveCodevalancheDesktopPtyReplay} from "@/lib/desktop/codevalancheDesktopPtyReplayCursor.cjs";
    const options=${JSON.stringify(options)};
    const owner={kind:"user",seam:"user_terminal_ui",agentId:null,agentLabel:null,agentRunId:null};
    const record=id=>({sessionId:id,owner,shell:"powershell",cwd:"C:/synthetic",workspaceRoot:"C:/synthetic",pid:4242,startedAt:"2026-10-15T08:00:00Z"});
    const live=new Map((options.ids||["s1"]).map(id=>[id,record(id)]));const ended=[];const writes=[];const output=[];const replayCalls=[];const pendingList=[];const pendingReplay=[];const pendingPlan=[];let conversation=options.conversation||{workspaceId:"w1",conversationId:"c1"};let rerender=null;
    let listener=null,controller=null,show=null,holdList=!!options.pendingList,nextId=3;
    const replay=(from,data)=>{const log=createCodevalancheDesktopPtyReplayLog();let chunk="",size=0;for(const char of data){const width=new TextEncoder().encode(char).length;if(size+width>(options.replayEntryBytes||32768)){appendCodevalancheDesktopPtyReplayLog(log,chunk);chunk="";size=0}chunk+=char;size+=width}if(chunk)appendCodevalancheDesktopPtyReplayLog(log,chunk);return {ok:true,replay:resolveCodevalancheDesktopPtyReplay(log,from)}};
    globalThis.codevalancheDesktop={platform:"win32",pty:{
      plan(request){const answer={ok:true,sessionId:"s"+nextId++,plan:{workspaceRoot:request.workspaceRoot,cwd:request.workspaceRoot,shell:request.shell,risk:"allow",reason:null,owner}};return options.pendingPlan?new Promise(resolve=>pendingPlan.push(()=>resolve(answer))):Promise.resolve(answer)},
      async start(request){live.set(request.sessionId,record(request.sessionId));return {ok:true,sessionId:request.sessionId,pid:4242,startedAt:"2026-10-15T08:00:00Z",owner}},
      async write(id,data){
        if(!validWrite({sessionId:id,data}))return {ok:false,error:"codevalanche_pty_invalid_input"};
        if(options.refuseWriteAfter!==undefined&&writes.length>=options.refuseWriteAfter){if(options.throwWrite)throw new Error("synthetic transport refusal");return {ok:false,error:"synthetic refusal"}};
        writes.push([id,data]);
        if(writes.length===1&&options.switchAfterWrite)flushSync(()=>controller.activateTab("s2"));
        if(writes.length===1&&options.exitAfterWrite)window.__pty.end(id);
        return {ok:true}
      },async resize(id,cols,rows){return {ok:true,cols,rows}},async interrupt(){return {ok:true}},async close(id){live.delete(id);return {ok:true}},
      list(){const snapshot={ok:true,sessions:[...live.values()],ended:[...ended]};return holdList?new Promise(resolve=>pendingList.push(()=>resolve(snapshot))):Promise.resolve(snapshot)},
      replay(id,from){replayCalls.push([id,from]);return options.pendingReplay?new Promise(resolve=>pendingReplay.push(data=>resolve(typeof data==="string"?replay(from,data):data))):Promise.resolve(replay(from,""))},
      subscribe(fn){listener=fn;return()=>{if(listener===fn)listener=null}},
    }};
    function Terminal(){controller=useCodevalancheStudioPtySessions({workspaceRoot:"C:/synthetic",conversation});return null}
    function App(){const [shown,setShown]=React.useState(true);const [,force]=React.useReducer(x=>x+1,0);rerender=()=>flushSync(force);show=value=>flushSync(()=>setShown(value));if(!shown)controller=null;return shown?<Terminal/>:null}
    const root=createRoot(document.getElementById("root"));flushSync(()=>root.render(<App/>));
    window.__pty={get c(){return controller},writes,output,replayCalls,pendingList,pendingReplay,pendingPlan,setConversation(next){conversation=next;rerender()},finishPlan(){pendingPlan.shift()?.()},
      read(){return {sessions:controller?.sessions.map(s=>({id:s.sessionId,status:s.status}))||[],active:controller?.activeSessionId,acceptsInput:controller?.acceptsInput,adoption:controller?.initialAdoption.status,error:controller?.error,outputNotice:controller?.outputNotice??null}},
      finishList(){holdList=false;pendingList.shift()?.()}, finishReplay(data){pendingReplay.shift()?.(data)},
      end(id,closedByUser=false,emit=true){live.delete(id);const event={type:"exit",sessionId:id,exitCode:0,signal:null,endedAt:"2026-10-15T08:01:00Z",closedByUser};ended.push({...record(id),...event});if(emit)flushSync(()=>listener?.(event))},
      data(id,data,from,drops=null){flushSync(()=>listener?.({type:"data",sessionId:id,data,fromOffset:from,toOffset:from+new TextEncoder().encode(data).length,drops}))},
      watch(id){controller.registerWriter(id,chunk=>output.push(chunk))},hide(){show(false)},show(){show(true)},reverse(){const records=[...live.entries()].reverse();live.clear();for(const entry of records)live.set(...entry)},
    };
  `
}
