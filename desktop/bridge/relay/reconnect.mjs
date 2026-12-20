// Reconnection policy shared by every relay endpoint (desktop host, browser,
// phone). Pure: no Worker/Node/DOM imports, so the desktop copies the exact
// bytes to desktop/bridge/relay/reconnect.mjs like transport.mjs.
//
// Retry: jittered exponential backoff from 1 s up to 5 min. The attempt count
// resets only after a connection stayed up 30 s, so a link that drops right
// after connecting keeps backing off instead of hammering the relay.
// Wake (visibility, online, resume from sleep): first probe the existing
// connection. After a long silence (>= 10 s since anything arrived) also start
// a replacement 150 ms later and keep whichever answers first.
export const RECONNECT_POLICY=Object.freeze({minDelayMs:1000,maxDelayMs:300000,stableResetMs:30000,longSleepMs:10000,replacementDelayMs:150,probeTimeoutMs:2000,heartbeatIdleMs:20000,heartbeatTimeoutMs:10000});

/** Delay before retry number `attempt` (0 based): ceiling*(0.8..1.2), within [base,max]. */
export function reconnectDelay(attempt,{baseMs=RECONNECT_POLICY.minDelayMs,maxMs=RECONNECT_POLICY.maxDelayMs,random=Math.random}={}){
 const ceiling=Math.min(maxMs,baseMs*2**Math.min(Math.max(0,attempt|0),30));
 return Math.min(maxMs,Math.max(baseMs,Math.round(ceiling*(0.8+0.4*random()))));
}

export class ReconnectBackoff{
 #attempt=0;#since=null;#base;#max;#stable;#random;#now
 constructor({baseMs=RECONNECT_POLICY.minDelayMs,maxMs=RECONNECT_POLICY.maxDelayMs,stableResetMs=RECONNECT_POLICY.stableResetMs,random=Math.random,now=()=>Date.now()}={}){this.#base=baseMs;this.#max=maxMs;this.#stable=stableResetMs;this.#random=random;this.#now=now;}
 get attempt(){return this.#attempt;}
 /** A connection is up. Its age decides, when it drops, whether retries start over. */
 connected(){this.#since=this.#now();}
 /** The connection dropped (or an attempt failed). Returns the delay before the next try. */
 next(){
  if(this.#since!==null&&this.#now()-this.#since>=this.#stable)this.#attempt=0;
  this.#since=null;
  return reconnectDelay(this.#attempt++,{baseMs:this.#base,maxMs:this.#max,random:this.#random});
 }
}

/** Wake check. probe(): Promise<boolean> (existing connection answered).
 * replace(signal): Promise<channel>. Resolves {winner:'existing'} or
 * {winner:'replacement',channel}; a replacement that loses is closed via
 * discard(channel). Rejects only when both fail. */
export function raceReconnect({probe,replace,discard=channel=>{try{channel?.close?.();}catch{}},idleMs=0,longSleepMs=RECONNECT_POLICY.longSleepMs,replacementDelayMs=RECONNECT_POLICY.replacementDelayMs,setTimer=setTimeout,clearTimer=clearTimeout}){
 return new Promise((resolve,reject)=>{
  let settled=false,timer=null,controller=null,probeFailed=false,replaceFailed=false,replaceStarted=false;
  const win=value=>{if(settled)return false;settled=true;if(timer!==null)clearTimer(timer);resolve(value);return true;};
  const startReplacement=()=>{
   if(settled||replaceStarted)return;replaceStarted=true;timer=null;controller=new AbortController();
   Promise.resolve().then(()=>replace(controller.signal)).then(channel=>{if(!win({winner:'replacement',channel}))discard(channel);},error=>{replaceFailed=true;if(probeFailed&&!settled){settled=true;reject(error??Error('relay_reconnect_failed'));}});
  };
  if(idleMs>=longSleepMs){timer=setTimer(startReplacement,replacementDelayMs);timer?.unref?.();}
  Promise.resolve().then(probe).then(ok=>{if(ok===true){if(win({winner:'existing'}))controller?.abort();return;}throw Error('relay_probe_failed');}).catch(error=>{
   probeFailed=true;if(settled)return;
   if(!replaceStarted){if(timer!==null){clearTimer(timer);timer=null;}startReplacement();}
   else if(replaceFailed){settled=true;reject(error);}
  });
 });
}
