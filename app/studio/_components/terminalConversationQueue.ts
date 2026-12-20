type Message={workspaceId:string;conversationId:string;text:string}
/** Serialize composer handoffs; every text is saved before it waits. */
export function createTerminalConversationQueue(ports:{stage:(message:Message,send:boolean)=>boolean;isPending:(message:Message)=>boolean;now:()=>number;epoch?:()=>number;cancel?:(message:Message)=>void}) {
  const queue:{message:Message;expires:number;epoch:number}[]=[]
  let active:{message:Message;epoch:number}|null=null
  function tick() {
    const epoch=ports.epoch?.()??0
    if(active&&active.epoch!==epoch){ports.cancel?.(active.message);active=null}
    if(active&&ports.isPending(active.message)) {
      if(queue[0]&&queue[0].expires<ports.now())queue.splice(0)
      return
    }
    active=null
    while(queue.length) {
      const next=queue.shift()!
      if(next.expires<ports.now()||next.epoch!==epoch)continue
      if(ports.stage(next.message,true)) {active={message:next.message,epoch:next.epoch};break}
    }
  }
  return {enqueue(message:Message){if(!ports.stage(message,false))return false;queue.push({message,expires:ports.now()+90000,epoch:ports.epoch?.()??0});tick();return true},tick}
}
