import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { EventEmitter } from "node:events"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, rm } from "node:fs/promises"
import path from "node:path"
import { PassThrough, Writable, type Duplex } from "node:stream"
import { agentTurnPrivateQuery, agentTurnProfile, observeAgentTurnGuardianCustody, resolveAgentTurnGuardianExecutable } from "./agentTurnGuardianCustody.ts"
import { readAgentTurnJournalContext } from "./agentTurnJournalLifecycle.ts"
import { terminateCodevalancheDesktopCodexCliAppServerTree } from "./codevalancheDesktopCodexCliProcessTree.ts"
import type { AgentTurnCustodyRef } from "./agentTurnJournalCustody.ts"

type Environment=Record<string,string|undefined>
type LaunchOptions={cwd:string;env:Environment}
type Context=NonNullable<ReturnType<typeof readAgentTurnJournalContext>>
type ClosedProcess={code:number|null;signal:NodeJS.Signals|null}

function guardianTargetLaunch(child:ChildProcessWithoutNullStreams,attemptId:string,processIdentity:string):Promise<{neverStarted:boolean;closed?:ClosedProcess}> {
  return new Promise(resolve=>{
    const control=(child.stdio as readonly unknown[])[5] as Duplex
    let buffered="",settled=false
    const finish=(result:{neverStarted:boolean;closed?:ClosedProcess})=>{
      if(settled)return
      settled=true;control.removeListener("data",data);control.resume();child.removeListener("close",closed);resolve(result)
    }
    const closed=(code:number|null,signal:NodeJS.Signals|null)=>finish({neverStarted:false,closed:{code,signal}})
    const data=(chunk:Buffer)=>{
      buffered+=chunk.toString("utf8")
      if(buffered.length>65536){control.removeListener("data",data);control.resume();return}
      let newline:number
      while((newline=buffered.indexOf("\n"))>=0){
        const line=buffered.slice(0,newline);buffered=buffered.slice(newline+1)
        try {
          const event=JSON.parse(line) as Record<string,unknown>
          if(event.format!=="codevalanche.agent-turn-guardian-live/v1"||event.attemptId!==attemptId||event.processIdentity!==processIdentity)continue
          if(event.event==="targetStarted")finish({neverStarted:false})
          else if(event.event==="targetLaunchFailed"&&event.noTargetStarted===true)finish({neverStarted:true})
        }catch { /* An invalid event never authorizes a second CLI launch. */ }
      }
    }
    control.on("data",data);control.on("error",()=>{});child.once("close",closed)
  })
}

async function commandPath(command: string, options: LaunchOptions): Promise<string> {
  if(path.isAbsolute(command)) return command
  const directories=options.env.PATH??options.env.Path??(process.platform==="win32"?process.env.PATH:"/usr/bin:/bin")??""
  for(const directory of directories.split(path.delimiter)) {
    const candidate=path.resolve(options.cwd,directory||".",command)
    try {
      await access(/*turbopackIgnore: true*/candidate, constants.X_OK)
      return candidate
    } catch { /* Same PATH order as execvp. */ }
  }
  throw new Error("turn_cli_executable_unavailable")
}

/** A transparent child facade while native custody setup completes. No prompt, argv or env enters the journal. */
class AgentTurnGuardianChild extends EventEmitter {
  readonly stdout=new PassThrough()
  readonly stderr=new PassThrough()
  readonly stdin:Writable
  readonly agentTurnCustody:AgentTurnCustodyRef
  #child:ChildProcessWithoutNullStreams|null=null
  #owner:Duplex|null=null
  #ready:Promise<ChildProcessWithoutNullStreams>
  #closed:Promise<void>
  #resolveClosed!:()=>void
  #stopping=false
  #pendingSignal:NodeJS.Signals|number|undefined
  #context:Context
  #attemptId=randomUUID()
  #processIdentity=randomUUID()
  #guardian=false
  #reportedError=false
  exitCode:number|null=null
  signalCode:NodeJS.Signals|null=null
  get pid():number|undefined {return this.#child?.pid}
  get killed():boolean {return this.#stopping}
  constructor(context:Context,custody:AgentTurnCustodyRef,command:string,args:readonly string[],options:LaunchOptions) {
    super();this.#context=context;this.agentTurnCustody=custody
    this.#closed=new Promise(resolve=>{this.#resolveClosed=resolve})
    this.#ready=this.#open(command,args,options)
    this.stdin=new Writable({
      write:(chunk,_encoding,callback)=>{void this.#ready.then(child=>child.stdin.write(chunk,callback),error=>callback(error as Error))},
      final:callback=>{void this.#ready.then(child=>child.stdin.end(callback),error=>callback(error as Error))},
    })
    this.stdin.on("error",error=>{if(!this.#stopping)this.#reportError(error)})
    void this.#ready.catch(error=>{this.stdout.end();this.stderr.end();this.#resolveClosed();this.#reportError(error);this.emit("exit",null,null);this.emit("close",null,null)})
  }
  #reportError(error:unknown):void {
    if(this.#reportedError)return
    this.#reportedError=true
    if(this.listenerCount("error"))this.emit("error",error)
  }
  async #open(command:string,args:readonly string[],options:LaunchOptions):Promise<ChildProcessWithoutNullStreams> {
    const executable=await resolveAgentTurnGuardianExecutable(this.#context.env)
    let file:string|undefined
    let child:ChildProcessWithoutNullStreams
    let closedBeforeBind:ClosedProcess|undefined
    if(executable) {
      let guardian:ChildProcessWithoutNullStreams|undefined
      try {
        file=await agentTurnPrivateQuery(this.#context.env,{format:"codevalanche.agent-turn-guardian-launch/v1",workspaceRoot:this.#context.workspaceRoot,stateBase:agentTurnProfile(this.#context.env),custody:this.agentTurnCustody,ownerPid:process.pid,
          executable:await commandPath(command,options),args:[...args],cwd:options.cwd,attemptId:this.#attemptId,processIdentity:this.#processIdentity})
        guardian=spawnCodevalancheBackgroundProcess(executable,["--agent-turn-guardian",file],{cwd:options.cwd,env:options.env as NodeJS.ProcessEnv,stdio:["pipe","pipe","pipe","pipe","ignore","pipe"]}) as ChildProcessWithoutNullStreams
        const startedGuardian=guardian
        await new Promise<void>((resolve,reject)=>{
          const started=()=>{startedGuardian.removeListener("error",failed);resolve()}
          const failed=(error:Error)=>{startedGuardian.removeListener("spawn",started);reject(error)}
          startedGuardian.once("spawn",started);startedGuardian.once("error",failed)
        })
      }catch {
        if(file)await rm(/*turbopackIgnore: true*/file,{force:true}).catch(()=>{})
        guardian=undefined
      }
      if(guardian){
        this.#guardian=true;this.#owner=guardian.stdio[3] as Duplex;this.#child=guardian
        const closed=new Promise<ClosedProcess>(resolve=>guardian!.once("close",(code,signal)=>resolve({code,signal})))
        const launched=guardianTargetLaunch(guardian,this.#attemptId,this.#processIdentity)
        if(this.#stopping)this.#owner.destroy()
        const status=await launched
        if(status.neverStarted){
          this.#owner.destroy();await closed;this.#guardian=false;this.#owner=null
          child=await this.#openUncontrolled(command,args,options)
        }else{child=guardian;closedBeforeBind=status.closed}
      }else{
        child=await this.#openUncontrolled(command,args,options)
      }
    } else {
      child=await this.#openUncontrolled(command,args,options)
    }
    this.#child=child
    child.stdout.pipe(this.stdout);child.stderr.pipe(this.stderr)
    child.once("error",error=>{this.#reportError(error)})
    let exitSeen=false
    const exit=(code:number|null,signal:NodeJS.Signals|null)=>{if(exitSeen)return;exitSeen=true;this.exitCode=code;this.signalCode=signal;this.emit("exit",code,signal)}
    const close=(code:number|null,signal:NodeJS.Signals|null)=>{
      exit(code,signal)
      this.exitCode=code;this.signalCode=signal;this.#owner?.destroy();this.#resolveClosed()
      // Process completion remains the CLI's result. Custody is queried separately;
      // a failed proof must not become an unhandled late provider error.
      this.emit("close",code,signal)
      if(file)void rm(/*turbopackIgnore: true*/file,{force:true}).catch(()=>{})
    }
    child.once("exit",exit);child.once("close",close)
    if(closedBeforeBind)setImmediate(()=>{exit(closedBeforeBind!.code,closedBeforeBind!.signal);close(closedBeforeBind!.code,closedBeforeBind!.signal)})
    if(this.#stopping){if(this.#guardian)this.#owner?.destroy();else child.kill(this.#pendingSignal)}
    return child
  }
  async #openUncontrolled(command:string,args:readonly string[],options:LaunchOptions):Promise<ChildProcessWithoutNullStreams> {
    // No untracked writer may follow a prepared-but-never-started ticket.
    // This metadata transition completes before the original launch is allowed.
    const {requestAgentTurnJournal}=await import("./agentTurnJournal.ts")
    try {
      await requestAgentTurnJournal({workspaceRoot:this.#context.workspaceRoot,id:this.#context.runId,action:"markCustodyUncontrolled",custodyRefs:[this.agentTurnCustody],env:this.#context.env})
    }catch(error) {
      const result=await requestAgentTurnJournal({workspaceRoot:this.#context.workspaceRoot,id:this.#context.runId,action:"abandon",env:this.#context.env})
      const reference=this.agentTurnCustody
      const fenced=result.turn?.status==="unavailable"&&result.turn.recoveryRequiresContainment===true&&result.turn.custodyRefs?.some(stored=>stored.turnId===reference.turnId&&stored.ticket===reference.ticket&&stored.kind===reference.kind
        &&stored.binding.generation===reference.binding.generation&&stored.binding.operationId===reference.binding.operationId&&stored.binding.runId===reference.binding.runId&&stored.binding.requestSha256===reference.binding.requestSha256)
      if(!fenced)throw error
    }
    return spawnCodevalancheBackgroundProcess(command,args,{cwd:options.cwd,env:options.env as NodeJS.ProcessEnv,stdio:["pipe","pipe","pipe"],detached:process.platform!=="win32"})
  }
  kill(signal?:NodeJS.Signals|number):boolean {
    this.#stopping=true;this.#pendingSignal=signal
    if(this.#guardian){this.#owner?.destroy();return true}
    if(this.#child)return this.#child.kill(signal)
    return true
  }
  async stopOwned():Promise<boolean> {
    this.#stopping=true
    let child:ChildProcessWithoutNullStreams
    try {child=await this.#ready}catch{return false}
    if(this.#guardian)this.#owner?.destroy()
    else if(child.pid) return terminateCodevalancheDesktopCodexCliAppServerTree({pid:child.pid,platform:process.platform,env:this.#context.env as Record<string,string>})
    await this.#closed
    return this.waitOwnedClosed()
  }
  async waitOwnedClosed():Promise<boolean> {
    await this.#closed
    if(!this.#guardian)return false
    try {
      const observed=await observeAgentTurnGuardianCustody({workspaceRoot:this.#context.workspaceRoot,custody:this.agentTurnCustody,env:this.#context.env,attemptId:this.#attemptId,processIdentity:this.#processIdentity})
      return observed.attemptClosed===true
    } catch {return false}
  }
}

/** No context means no new policy: callers retain their existing unjournaled launch path. */
export function spawnAgentTurnJournalChild(command:string,args:readonly string[],options:LaunchOptions):AgentTurnGuardianChild|null {
  const context=readAgentTurnJournalContext()
  const custody=context?.session.custody?.()
  return context&&custody?.kind==="guardian"?new AgentTurnGuardianChild(context,custody,command,args,options):null
}
