import assert from 'node:assert/strict'
import test from 'node:test'
import { requestCodevalancheWebRemote } from '../../app/studio/_components/codevalancheWebRemoteOwnerClient.ts'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from '../_helpers/codevalancheChromiumComponentBundle.mts'

// The PC answers through the same request the Settings screen makes.
const answer = (body: unknown) => requestCodevalancheWebRemote(undefined, async () => Response.json(body))

const state = { available: true, enabled: true, relay: 'connected', pending: [], matching: [], browsers: [] }
const invitation = { code: 'A0HZ-79JK', expiresAt: Date.now() + 60000 }
const browser = { requestId: 'aa55ccdd-abcd-4444-9999-123456789012', browser: 'Safari', os: 'macOS' }
const match = { ...browser, code: '015026', expiresAt: invitation.expiresAt }

test('PC accepts the displayed invitation from open-pairing and no legacy relay credentials', async () => {
  const valid = { ok: true, state, invitation }
  assert.deepEqual(await answer(valid), valid)
  for (const bad of [
    { v: 1, url: 'wss://example.invalid', nonce: '0'.repeat(64), expiresAt: invitation.expiresAt },
    { ...invitation, code: 'A0IZ-79JK' }, { ...invitation, code: '015026' }, { ...invitation, code: 'ABCD-EFGH!' },
    { ...invitation, expiresAt: null }, { ...invitation, nonce: '0'.repeat(64) },
  ]) assert.equal((await answer({ ...valid, invitation: bad })).ok, false)
})

test('PC validates matching and confirmed requests before rendering either list', async () => {
  const read = async (update: object) => (await answer({ ok: true, state: { ...state, ...update } })).ok
  assert.ok(await read({ matching: [match] }))
  assert.ok(await read({ pending: [match] }))
  for (const key of ['pending', 'matching']) {
    for (const malformed of [undefined, null, {}, [null], [{ ...match, code: 'A0HZ-79JK' }], [{ ...match, os: '' }]]) {
      assert.equal(await read({ [key]: malformed }), false)
    }
  }
  assert.equal(await read({ matching: [match, match], pending: [match, match] }), false)
})

test('Settings shows the invitation from the PC, checks the matching code and allows revocation', async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      'lib/desktop/codevalancheFeatureFlagDefaults': 'module.exports = {phoneCompanion:false,webRemote:true}',
      'lib/localization/codevalancheLocalizationRuntime': 'exports.useCodevalancheLocalization=()=>({translator:{t:key=>key}})',
      'lib/localization/codevalancheSettingsLocalization': 'exports.formatCodevalancheSettingsRelativeTime=()=>""',
      'lib/client-runtime/codevalancheRouteRequest': `
        window.pcCommands=[]
        const row=${JSON.stringify(match)}
        const state=${JSON.stringify(state)}
        exports.codevalancheRouteFetch=async (path, req)=>{
          if(path!='/api/codevalanche-desktop/web-remote')throw Error('wrong route')
          const command=req.body&&JSON.parse(req.body)
          if(command)window.pcCommands.push(command)
          if (command?.action==='approve') {
            state.pending=[]
            state.browsers=[{...${JSON.stringify(browser)},lastUsedAt:null}]
          }
          if (command?.action==='revoke')state.browsers=[]
          return Response.json({ok:true,state,invitation:command?.action==='open-pairing'?{code:'A0HZ-79JK',expiresAt:Date.now()+60000}:undefined})
        }
        window.advancePairing=confirmed=>{
          state.matching=confirmed?[]:[row]
          state.pending=confirmed?[row]:[]
        }
      `,
    },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {CodevalancheDesktopWebRemoteSection} from '@/app/studio/settings/_components/CodevalancheDesktopWebRemoteSection'
      import {CodevalancheWebRemoteApprovals} from '@/app/studio/_components/CodevalancheWebRemoteApprovals'
      const node=document.createElement('main')
      document.body.appendChild(node)
      createRoot(node).render(<><CodevalancheDesktopWebRemoteSection/><CodevalancheWebRemoteApprovals/></>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  page.setDefaultTimeout(5000)
  const button = (action: string) => page.getByRole('button', { name: 'webRemote.' + action, exact: true })
  await button('pairBrowser').click()
  const code = page.getByTestId('web-remote-pairing-code')
  await code.getByText(invitation.code, { exact: true }).waitFor()
  await page.evaluate(() => (window as any).advancePairing(false))
  await page.clock.runFor(16000)
  await page.getByTestId('web-remote-pairing-matching').getByText('015 026').waitFor()
  assert.equal(await code.count(), 0)
  assert.equal(await button('approve').count(), 0)
  await page.evaluate(() => (window as any).advancePairing(true))
  await page.clock.runFor(16000)
  await page.getByRole('dialog').getByText('015 026').waitFor()
  await button('approve').click()
  await page.getByTestId('web-remote-browser-row').getByText('Safari · macOS').waitFor()
  await button('revoke').click()
  await page.getByTestId('web-remote-browser-row').waitFor({ state: 'detached' })
  assert.deepEqual(await page.evaluate(() => (window as any).pcCommands), [
    { action: 'open-pairing' }, { action: 'approve', requestId: browser.requestId, code: match.code },
    { action: 'revoke', requestId: browser.requestId },
  ])
  assert.deepEqual(errors, [])
})
