import {createInterface} from 'node:readline'
const send=frame=>process.stdout.write(JSON.stringify(frame)+'\n')
for await(const line of createInterface({input:process.stdin})) {
  const frame=JSON.parse(line)
  switch(frame.method) {
    case 'initialize':send({jsonrpc:'2.0',id:frame.id,result:{protocolVersion:1,agentCapabilities:{}}});break
    case 'session/new':send({jsonrpc:'2.0',id:frame.id,result:{sessionId:'fixture-session'}});break
    case 'session/prompt':
      if(frame.params.sessionId!=='fixture-session')throw Error('session binding missing')
      if(frame.params.prompt?.[0]?.text!=='fixture-case:empty') send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'fixture-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'fixture deepseek answer'}}}})
      send({jsonrpc:'2.0',id:frame.id,result:{stopReason:frame.params.prompt?.[0]?.text==='fixture-case:cancelled'?'cancelled':'end_turn'}});break
  }
}
