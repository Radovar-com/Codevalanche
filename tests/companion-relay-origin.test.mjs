import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../cloudflare/companion/worker.mjs'
import {deriveCompanionRelayRoomId} from '../cloudflare/companion/room.mjs'

// The phone app (Expo/React Native) always sends Origin = https://<relay host>.
test('relay admits its own origin like a native client and still refuses foreign origins', async()=>{
  const room=await deriveCompanionRelayRoomId('A'.repeat(43))
  const host='codevalanche-companion-relay.codevalanche.workers.dev'
  const env={ALLOWED_ORIGINS:'',ROOM_ID:'OWNER_CONFIG_REQUIRED',HOST_TOKEN_SHA256:'OWNER_CONFIG_REQUIRED',
    RELAY_IP_LIMITER:{limit:async()=>({success:true})},
    COMPANION_ROOMS:{idFromName:n=>n,get:()=>({fetch:async()=>new Response('upgraded',{status:200})})}}
  const call=origin=>worker.fetch(new Request(`https://${host}/v1/companion-relay/${room}`,{headers:{Upgrade:'websocket',...(origin?{Origin:origin}:{})}}),env)
  assert.equal((await call(null)).status,200)
  assert.equal((await call(`https://${host}`)).status,200)
  for(const foreign of ['https://evil.example',`http://${host}`,'null',`https://${host}.evil.example`])
    assert.equal((await call(foreign)).status,403,foreign)
})
