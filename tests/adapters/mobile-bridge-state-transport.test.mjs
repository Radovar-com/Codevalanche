import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { codevalancheTauriInternalsStub } from '../../desktop/src-tauri/tests/tauri_internals_stub.mjs'
import { isCodevalancheDesktopMobileBridgeStateResult, CODEVALANCHE_MOBILE_BRIDGE_PARITY_GUARDS } from "../../lib/desktop/host-contract/codevalancheDesktopHostMobileBridgeSchemas.ts"

const state={ok:true,status:'ready',accessEnabled:true,accessActivation:{temporary:false,expiresAt:null},delegation:'local-owner',port:7788,endpoints:['https://192.168.1.10:7788'],deviceCount:1,lastAuditAt:null,transport:'lan',boundHost:'0.0.0.0',pairing:'available'}

test('mobile bridge state accepts the connected relay transport the host reports and refuses invented ones',()=>{
  assert.equal(isCodevalancheDesktopMobileBridgeStateResult(state),true)
  assert.equal(isCodevalancheDesktopMobileBridgeStateResult({...state,transport:'lan_relay'}),true)
  for(const transport of ['remote','relay','unconfigured','',null])assert.equal(isCodevalancheDesktopMobileBridgeStateResult({...state,transport}),false)
})


import {buildLanPairingEnvelope} from '../../desktop/bridge/pairingEnvelope.mjs'

test('a pairing QR carrying the connected relay route (host.mjs shape) passes; a malformed route does not',()=>{
  const endpoints=['https://192.168.1.10:7788'],code='123456',expiresAt=Date.now()+120000
  const lan=JSON.parse(buildLanPairingEnvelope({code,nonce:'a'.repeat(64),endpoints,expiresAt,spkiSha256:Buffer.alloc(32,7).toString('base64')}))
  const room='R'.repeat(43),relay={v:1,url:`wss://relay.example/v1/companion-relay/${room}`,roomId:room,pairDeviceId:'pair_abc',epoch:1}
  const result=qr=>({ok:true,code,expiresAt,endpoints,qrPayload:JSON.stringify(qr)})
  assert.equal(isCodevalancheDesktopMobileBridgeOpenPairingResult(result(lan)),true)
  assert.equal(isCodevalancheDesktopMobileBridgeOpenPairingResult(result({...lan,relay})),true)
  for(const bad of [{...relay,url:relay.url.replace(room,'other')},{...relay,url:'https'+relay.url.slice(3)},{...relay,epoch:0},{...relay,hostToken:'x'},{...relay,pairDeviceId:'bad id'}])
    assert.equal(isCodevalancheDesktopMobileBridgeOpenPairingResult(result({...lan,relay:bad})),false)
})

import {normalizePairingHostName} from '../../desktop/bridge/pairingEnvelope.mjs'

const { isCodevalancheDesktopMobileBridgeStateRequest, isCodevalancheDesktopMobileBridgeOpenPairingResult } = CODEVALANCHE_MOBILE_BRIDGE_PARITY_GUARDS

test('the QR may name the PC (top-level hostName, optional, 1-64 chars, never address-like) and the validators accept it',()=>{
  const endpoints=['https://192.168.1.10:7788'],code='123456',expiresAt=Date.now()+120000,pin=Buffer.alloc(32,7).toString('base64')
  const mint=hostName=>JSON.parse(buildLanPairingEnvelope({code,nonce:'a'.repeat(64),endpoints,expiresAt,spkiSha256:pin,hostName}))
  assert.equal(mint('Studio-PC').hostName,'Studio-PC')
  assert.equal(mint('  Studio-PC  ').hostName,'Studio-PC')
  assert.equal(mint('x'.repeat(64)).hostName,'x'.repeat(64))
  assert.equal('hostName' in mint(undefined),false,'older shape unchanged without a name')
  for(const none of ['', '   ', 'x'.repeat(65), '192.168.1.5', 'fe80::1', 'pc:7788', 'https://pc', 'a/b', 'a\\b', 'me@pc', 'a\nb', 'a\u202eb', 7])
    assert.equal('hostName' in mint(none),false,JSON.stringify(none))
  const result=qr=>({ok:true,code,expiresAt,endpoints,qrPayload:JSON.stringify(qr)})
  const room='R'.repeat(43),relay={v:1,url:`wss://relay.example/v1/companion-relay/${room}`,roomId:room,pairDeviceId:'pair_abc',epoch:1}
  assert.equal(isCodevalancheDesktopMobileBridgeOpenPairingResult(result(mint('Studio-PC'))),true)
  assert.equal(isCodevalancheDesktopMobileBridgeOpenPairingResult(result({...mint('Studio-PC'),relay})),true)
  for(const bad of ['', 'x'.repeat(65), 'a\nb', ' pad', 'pc:1', 'a/b', '10.0.0.1', 7]) assert.equal(isCodevalancheDesktopMobileBridgeOpenPairingResult(result({...mint(undefined),hostName:bad})),false,JSON.stringify(bad))
})

test('the real bridge keeps the phone null request and forwards only the explicit local read from the PC card', async () => {
  const calls = []
  const window = codevalancheTauriInternalsStub({
    invoke: async (method, { request }) => calls.push([method, request]),
  })
  const source = readFileSync(new URL('../../desktop/src-tauri/src/desktop-host-bridge.js', import.meta.url), 'utf8')
  vm.runInNewContext(source, { window, URL, __MOBILE_BRIDGE_AVAILABLE__: true, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36 })
  await window.codevalancheDesktop.mobileBridge.getState()
  await window.codevalancheDesktop.mobileBridge.getState({ scope: 'local_pc' })
  assert.deepEqual(calls, [
    ['mobile_bridge_get_state', null],
    ['mobile_bridge_get_state', { scope: 'local_pc' }],
  ])
})

test('a scoped PC status: on loopback it advertises nothing, on the LAN it is ready with its addresses', () => {
  const local = { ...state, boundHost: '127.0.0.1', endpoints: [] }
  const lan = { ...state, boundHost: '0.0.0.0', pairing: 'available', status: 'ready' }
  const request = { scope: 'local_pc' }
  assert.equal(isCodevalancheDesktopMobileBridgeStateRequest(null), true)
  assert.equal(isCodevalancheDesktopMobileBridgeStateResult(local), false)
  assert.equal(isCodevalancheDesktopMobileBridgeStateResult(local, request), true)
  assert.equal(isCodevalancheDesktopMobileBridgeStateResult(lan, request), true)
  assert.equal(isCodevalancheDesktopMobileBridgeStateResult({ ...lan, transport: 'lan_relay' }, request), true)
  for (const invalid of [{}, { scope: 'pc' }, { ...request, enable: true }, 'local_pc']) {
    assert.equal(isCodevalancheDesktopMobileBridgeStateRequest(invalid), false)
    assert.equal(isCodevalancheDesktopMobileBridgeStateResult(local, invalid), false)
  }
  for (const patch of [
    { boundHost: '127.0.0.2' }, { boundHost: '::1' }, { status: 'unknown' }, { pairing: 'unknown' },
    { endpoints: ['https://127.0.0.1:7788'] }, { endpoints: ['https://192.168.1.20:7788'] },
  ]) assert.equal(isCodevalancheDesktopMobileBridgeStateResult({ ...local, ...patch }, request), false, JSON.stringify(patch))
  for (const patch of [
    { endpoints: [] }, { status: 'starting' }, { pairing: 'requires_tls' }, { endpoints: ['http://192.168.1.20:7788'] },
  ]) assert.equal(isCodevalancheDesktopMobileBridgeStateResult({ ...lan, ...patch }, request), false, JSON.stringify(patch))
})
