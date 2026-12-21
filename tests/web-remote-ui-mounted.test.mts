import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from './_helpers/codevalancheChromiumComponentBundle.mts'
import { buildWebRemote } from '../web-remote/build.mjs'
import postcss from 'postcss'
import tailwind from '@tailwindcss/postcss'
import { CODEVALANCHE_SETTINGS_MESSAGES_AR } from '../lib/localization/bundles/arSettings.ts'
let sharedCss: Promise<string> | undefined
function actualSharedCss() {
  return sharedCss ??= (async()=>{
    const result=await buildWebRemote({output:path.resolve('.dev-profile','ui-flow-style-'+process.pid)})
    const filename=result.files.find((file:string)=>/^assets\/shared\..+\.css$/.test(file))
    assert.ok(filename)
    return readFile(path.join(result.output,filename),'utf8')
  })()
}

test('the official Web Remote browser entry builds its shared assets', async () => {
  let css: string
  try {
    css = await actualSharedCss()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const lines = error.message.split(/\r?\n/u)
    const modules = lines.filter(line => line.startsWith('ERROR in '))
    const blockedGlobals = lines.filter(line => line === 'Module parse failed: browser_node_global_refused: process')
    const missingPresence = lines.filter(line => line.startsWith("Module not found: Error: Can't resolve '@radix-ui/react-presence'"))
    const blockedCredential = modules.some(line => line === 'ERROR in ./lib/desktop/codevalancheDesktopProviderCredentialProvenance.ts')
    const blockedEnvironment = modules.some(line => line === 'ERROR in ./lib/desktop/codevalancheHarnessEnvironmentPolicy.ts')
    const missingRadix = ['dialog', 'select', 'tooltip'].every(name => modules.some(line => line.includes('/@radix-ui/react-' + name + '/')))
    if (!blockedCredential || !blockedEnvironment || !missingRadix || blockedGlobals.length !== 2 || missingPresence.length !== 3 || modules.length !== 5) throw error
    assert.fail('The official Web Remote build must exclude desktop-only imports and resolve nested Radix dependencies')
  }
  assert.ok(css.trim(), 'the built browser bundle must emit its shared stylesheet')
})

async function compileSharedCss() {
  const from = path.resolve('app/globals.css')
  const source = await readFile(from, 'utf8')
  const sources = ['components', 'app/_components', 'app/studio', 'web-remote']
    .map(relative => `@source "${path.resolve(relative).replaceAll('\\', '/')}";`).join('\n')
  return (await postcss([tailwind({ optimize: true })]).process(source + '\n' + sources, { from, map: false })).css
}

const options = {
  workspaces: [{ id: 'workspace-one', name: 'Website', rootDir: 'C:/work/website' }], defaults: { modelId: 'codex:model-one' },
  conversations: [{ id: 'conversation-one', workspaceId: 'workspace-one', title: 'Review navigation', modelId: 'codex:model-one', permissionMode: ':read-only', reasoningEffort: 'high', updatedAt: '2026-10-22T12:00:00Z', messages: [
    { id: 'message-user', role: 'user', body: 'Review the mobile navigation.', createdAt: '2026-10-22T12:00:00Z' },
    { id: 'message-agent', role: 'assistant', body: '<img src="https://evil.invalid/x" onerror="window.__executed=true"><script>window.__executed=true</script> **literal agent text**', createdAt: '2026-10-22T12:01:00Z' },
  ] }],
}
async function mount(t: TestContext, settings: { status?: string; signedIn?: boolean; mfa?: 'totp' | 'phone'; setup?: boolean; failSend?: boolean; pairError?: string; textDelta?: boolean; twoProjects?: boolean; active?: "mine" | "other" } = {}, stylesheet = actualSharedCss) {
  assert.equal(existsSync(new URL('../web-remote/ui/WebRemoteApp.tsx', import.meta.url)), true, 'browser UI implementation is missing')
  const script = await buildCodevalancheChromiumBundle({ stubsBySpec:{
    'next/navigation':"module.exports=require('@/lib/browser-remote/browserRemoteNextNavigation');",
    'next/link':"module.exports=require('@/lib/browser-remote/BrowserRemoteLink').default;",
    'next/dynamic':"module.exports=()=>()=>null;",
  }, entry: `
    import React from 'react'; import {createRoot} from 'react-dom/client'; import {flushSync} from 'react-dom';
    import {WebRemoteApp} from '@/web-remote/ui/WebRemoteApp';
    const settings=${JSON.stringify(settings)}, data=${JSON.stringify(options)}, listeners=new Set();
    if (settings.twoProjects) {
      data.workspaces.push({ id:'workspace-two', name:'Desktop', rootDir:'C:/work/desktop' });
      data.conversations.push({ ...data.conversations[0], id:'conversation-two', workspaceId:'workspace-two', title:'Review desktop', messages:[] });
    }
    if (settings.active) data.conversations[0].lastRunId='run_1';
    const fixture=window.__remoteFixture={data,requests:[],events:[],activity:0};
    const auth={state:{status:settings.signedIn===false?'signed-out':'ready'},async signIn(email,password){fixture.events.push({kind:'sign-in',email,passwordReceived:!!password});this.state=settings.mfa?{status:'mfa',factorType:settings.mfa}:{status:'ready'};},async verifyMfa(code){fixture.events.push({kind:'verify',codeReceived:!!code});this.state={status:'ready'};},async beginGoogleRedirect(){return 'https://account.invalid/auth/v1/authorize?provider=google&code_challenge=fixture'},async signOut(){fixture.events.push({kind:'account-sign-out'});this.state={status:'signed-out'};}};
    const client={state:{status:settings.status||'connected'},subscribe(callback){listeners.add(callback);return()=>listeners.delete(callback)},async pair(code){fixture.events.push({kind:'pair',code});if(settings.pairError)throw Error(settings.pairError);fixture.setStatus('matching','482917')},async confirmPairing(){fixture.events.push({kind:'confirm'});fixture.setStatus('waiting','482917')},async cancelPairing(){fixture.events.push({kind:'cancel'});fixture.setStatus('unpaired')},async reconnect(){fixture.events.push({kind:'retry'});fixture.setStatus('connected')},async activity(){fixture.activity++},async logout(){fixture.events.push({kind:'client-sign-out'});fixture.setStatus('unpaired')},async request(input){fixture.requests.push({method:input.method,path:input.path,body:input.body});if(input.path==='/mirror/runs'&&fixture.runsUnavailable)return {status:503,body:{ok:false}};if(input.path==='/mirror/runs')return {status:200,body:{ok:true,runs:fixture.ended?[]:[{runId:'run_1',conversationId:settings.active==='mine'?'conversation-one':'other',workspaceId:'workspace-one',status:'running'}]}};if(input.method==='POST'&&settings.failSend)throw Error('private-transport-error');return {status:200,body:input.method==='GET'?(settings.textDelta?fixture.delta(input.path):data):{ok:true,runId:'run-one'}}},dispose(){}};
    const held=data.conversations[0].messages[1].body, fp=n=>n.toString(16).padStart(64,'0'); let served=0, appended='';
    fixture.delta=path=>{const base=new URL(path,'https://x.invalid').searchParams.get('base');++served;
      if(base===fp(served-1)){const text=' chunk'+served, offset=held.length+appended.length;appended+=text;return {ok:true,textDelta:{v:1,base,fingerprint:fp(served),deltas:[{conversationId:'conversation-one',messageId:'message-agent',partId:'body',offset,text}]}}}
      const copy=JSON.parse(JSON.stringify(data));copy.conversations[0].messages[1].body=held+appended;return {...copy,textDelta:{v:1,fingerprint:fp(served)}}};
    fixture.setStatus=(status,matchingCode)=>{client.state={status,...(matchingCode?{matchingCode}:{})};for(const callback of listeners)callback(client.state)};
    const runtime=settings.setup?null:{auth,client};
    flushSync(()=>createRoot(document.getElementById('root')).render(<WebRemoteApp runtime={runtime} initialLocale='en' initialTheme='light' redirect={url=>fixture.events.push({kind:'redirect',url})}/>));window.__ready=true;
  ` })
  const fixture = await openCodevalancheChromiumBundle(t, script, { fakeClock: true, viewport: { width: 390, height: 844 } })
  await fixture.page.addStyleTag({ content: await stylesheet() })
  await fixture.page.locator('[data-slot="dialog-content"], [data-codevalanche-window-cover], [data-testid="codevalanche-studio-shell-layout"]').first().waitFor()
  await fixture.page.clock.runFor(500)
  return fixture
}

test('missing public config explains setup and exposes no unavailable sign-in or pairing actions; preferences remain real', async t => {
  const { page, errors } = await mount(t, { setup: true })
  await page.getByText('Web remote is not configured for this browser.', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Sign in', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Connect', exact: true }).count(), 0)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.clock.runFor(500)
  await page.getByRole('combobox', { name: 'Interface language', exact: true }).click()
  await page.clock.runFor(500)
  await page.getByRole('option', { name: /Arabic/ }).click()
  await page.waitForFunction(()=>document.documentElement.lang==='ar')
  await page.clock.runFor(500)
  assert.equal(await page.locator('html').getAttribute('dir'), 'rtl')
  assert.equal(await page.locator('html').getAttribute('lang'), 'ar')
  const modeName = CODEVALANCHE_SETTINGS_MESSAGES_AR['settings.appearance.rows.mode.label']
  const darkName = CODEVALANCHE_SETTINGS_MESSAGES_AR['settings.appearance.modes.dark.label']
  assert.ok(typeof modeName === 'string' && typeof darkName === 'string')
  const darkMode = page.getByRole('radiogroup', { name: modeName, exact: true })
    .getByRole('radio', { name: darkName, exact: true })
  await darkMode.click()
  assert.equal(await darkMode.getAttribute('aria-checked'), 'true')
  assert.equal(await page.locator('html').evaluate(element => element.classList.contains('dark')), true)
  assert.deepEqual(errors, [])
})

test('real password and phone MFA forms complete authentication without misleading authenticator instructions', async t => {
  const { page, errors } = await mount(t, { signedIn: false, status: 'unpaired', mfa: 'phone' })
  await page.getByLabel('Email', { exact: true }).fill('fixture@example.invalid')
  await page.getByLabel('Password', { exact: true }).fill('fixture-password')
  await page.getByRole('button', { name: 'Continue with Email', exact: true }).click()
  await page.getByLabel('Verification code', { exact: true }).waitFor()
  assert.equal(await page.getByText('Enter the verification code from your authenticator.', { exact: true }).count(), 0)
  await page.getByLabel('Verification code', { exact: true }).fill('123456')
  await page.getByRole('button', { name: 'Verify', exact: true }).click()
  await page.getByLabel('Pairing code', { exact: true }).waitFor()
  const events = await page.evaluate(() => (window as any).__remoteFixture.events)
  assert.deepEqual(events, [{ kind: 'sign-in', email: 'fixture@example.invalid', passwordReceived: true }, { kind: 'verify', codeReceived: true }])
  assert.deepEqual(errors, [])
})

test('Google sign-in follows the auth-generated full-page PKCE redirect', async t => {
  const { page } = await mount(t, { signedIn: false, status: 'unpaired' })
  await page.getByRole('button', { name: 'Log in with Google', exact: true }).click()
  assert.deepEqual(await page.evaluate(() => (window as any).__remoteFixture.events), [{ kind: 'redirect', url: 'https://account.invalid/auth/v1/authorize?provider=google&code_challenge=fixture' }])
})

test('pairing takes the PC code, shows the six-digit matching code, confirms it, and Cancel performs the real cancellation', async t => {
  const { page } = await mount(t, { status: 'unpaired' })
  await page.getByText('On your PC, open Settings, then Web remote, choose Pair a browser and type the code shown there.', { exact: true }).waitFor()
  await page.getByLabel('Pairing code', { exact: true }).fill('k7q4-9xmp')
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await page.getByText('482 917', { exact: true }).waitFor()
  await page.getByText('Your PC now shows a code too. Continue only if both codes are the same.', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'The codes match', exact: true }).click()
  await page.getByText('Approve this browser in Codevalanche on your PC.', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'The codes match', exact: true }).count(), 0)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  assert.deepEqual(await page.evaluate(() => (window as any).__remoteFixture.events), [{ kind: 'pair', code: 'k7q4-9xmp' }, { kind: 'confirm' }, { kind: 'cancel' }])
  await page.getByLabel('Pairing code', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('Pairing code', { exact: true }).inputValue(), '')
  assert.equal(await page.locator('[disabled]').count(), 0)
})

test('agent output is escaped literal text and reply sends only the conversation-owned allowed fields', async t => {
  const { page, errors } = await mount(t)
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').click()
  await page.getByText(options.conversations[0]!.messages[1]!.body, { exact: true }).waitFor()
  assert.equal(await page.locator('[data-codevalanche-untrusted="agent-output"]').count(), 1)
  assert.equal(await page.getByTestId('studio-chat-message-assistant').locator('img').count(), 0)
  assert.equal(await page.locator('script[src*="evil"], a[href*="evil"]').count(), 0)
  assert.equal(await page.evaluate(() => (window as any).__executed === true), false)
  assert.equal(await page.getByRole('button', { name: /Approve/ }).count(), 0)
  await page.getByLabel('Describe project changes', { exact: true }).fill('Please review the change.')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  const writes = await page.evaluate(() => (window as any).__remoteFixture.requests.filter((request: any) => request.method === 'POST'))
  // One command id per message, so a resend of it runs once on the PC (17 Dec 2026).
  assert.match(writes[0]?.body?.commandId ?? '', /^cmd_[0-9a-f]{32}$/)
  delete writes[0].body.commandId
  assert.deepEqual(writes, [{ method: 'POST', path: '/companion/runs', body: { workspaceRoot: 'C:/work/website', prompt: 'Please review the change.', modelId: 'codex:model-one', conversationId: 'conversation-one', reasoningEffort: 'high' } }])
  assert.deepEqual(errors, [])
})

test('connected Web remote colors follow the shared palette roles', async t => {
  const { page } = await mount(t, {}, compileSharedCss)
  const frame = page.getByTestId('codevalanche-studio-shell-layout')
  const sidebar = frame.getByRole('complementary')
  const heading = sidebar.getByRole('heading', { name: 'Conversations' })
  const toolbar = page.getByRole('button', { name: 'Sign out', exact: true }).locator('..')
  await heading.waitFor()
  await page.evaluate(() => {
    const root = document.documentElement.style
    root.setProperty('--cv-bg', 'rgb(30, 31, 32)')
    root.setProperty('--cv-surface', 'rgb(40, 41, 42)')
    root.setProperty('--cv-surface-raised', 'rgb(50, 51, 52)')
    root.setProperty('--cv-border-subtle', 'rgb(60, 61, 62)')
    root.setProperty('--cv-fg-muted', 'rgb(70, 71, 72)')
  })

  assert.deepEqual({
    page: await toolbar.locator('..').evaluate(node => getComputedStyle(node).backgroundColor),
    sidebar: await sidebar.evaluate(node => getComputedStyle(node).backgroundColor),
    conversation: await frame.locator(':scope > section').evaluate(node => getComputedStyle(node).backgroundColor),
    divider: await toolbar.evaluate(node => getComputedStyle(node).borderBottomColor),
    heading: await heading.evaluate(node => getComputedStyle(node).color),
  }, {
    page: 'rgb(30, 31, 32)',
    sidebar: 'rgb(50, 51, 52)',
    conversation: 'rgb(40, 41, 42)',
    divider: 'rgb(60, 61, 62)',
    heading: 'rgb(70, 71, 72)',
  })
})

test('long browser conversations follow the newest reply unless the reader scrolls up', async t => {
  const { page, errors } = await mount(t, { twoProjects: true })
  await page.setViewportSize({ width: 1280, height: 660 })
  const select = (name: string) => page.locator('[data-codevalanche-sidebar-row="conversation-' + name + '"]').click()
  async function extend(lines: number) {
    await page.evaluate(count => {
      const fixture = (window as any).__remoteFixture
      fixture.data.conversations[0].messages[1].body += '\nLong reply line'.repeat(count)
    }, lines)
    await page.clock.runFor(5300)
  }
  await extend(80)
  await select('one')
  const transcript = page.locator('section .overflow-auto').filter({ hasText: 'Long reply line' }).last()
  const gap = () => transcript.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)
  assert.ok(await gap() <= 2, 'opening a long thread should show the latest response')
  const height = await transcript.evaluate(element => element.scrollHeight)
  await extend(40)
  await page.waitForFunction(initial => (document.querySelector('section div.overflow-auto')?.scrollHeight ?? 0) > initial, height, { polling: 50, timeout: 3000 })
  await page.clock.runFor(100)
  assert.ok(await gap() <= 2, 'a growing response should stay visible')
  await transcript.evaluate(element => { element.scrollTop = 155; element.dispatchEvent(new Event('scroll')) })
  await extend(35)
  assert.equal(await transcript.evaluate(element => element.scrollTop), 155, 'do not move a reader who scrolled back')
  await select('two')
  await select('one')
  assert.ok(await gap() <= 2, 'switching back opens at the latest reply')
  assert.deepEqual(errors, [])
})

test('a streaming answer reaches the page as appended text deltas read every five seconds', async t => {
  const { page, errors } = await mount(t, { textDelta: true })
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').click()
  await page.clock.runFor(5_100)
  await page.clock.runFor(5_100)
  const shown = await page.locator('[data-codevalanche-untrusted="agent-output"]').textContent() ?? ''
  const paths = await page.evaluate(() => (window as any).__remoteFixture.requests.filter((request: any) => request.method === 'GET').map((request: any) => request.path))
  assert.equal(paths[0], '/companion/options?textDelta=1')
  assert.ok(paths.length >= 3 && paths.slice(1).every((path: string, index: number) => path === '/companion/options?textDelta=1&base=' + (index + 1).toString(16).padStart(64, '0')), paths.join('\n'))
  const streamed = options.conversations[0]!.messages[1]!.body + paths.slice(1).map((_: string, index: number) => ' chunk' + (index + 2)).join('')
  assert.equal(shown.trim(), streamed, paths.join('\n'))
  assert.deepEqual(errors, [])
})

test('five-second observation does not renew idle time; offline retry is an explicit control', async t => {
  const { page } = await mount(t)
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').waitFor()
  const initial = await page.evaluate(() => ({ reads: (window as any).__remoteFixture.requests.length, activity: (window as any).__remoteFixture.activity }))
  await page.clock.runFor(5_100)
  const after = await page.evaluate(() => ({ reads: (window as any).__remoteFixture.requests.length, activity: (window as any).__remoteFixture.activity }))
  assert.ok(after.reads > initial.reads)
  assert.equal(after.activity, initial.activity)
  await page.evaluate(() => (window as any).__remoteFixture.setStatus('offline'))
  await page.getByText('Connection to your PC lost', { exact: true }).waitFor()
  assert.equal((await page.getByRole('dialog').innerText()).includes('No message has been sent'), false)
  await page.getByRole('button', { name: 'Check again', exact: true }).click()
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').waitFor()
  assert.equal(await page.evaluate(() => (window as any).__remoteFixture.events.some((event: any) => event.kind === 'retry')), true)
  await page.evaluate(() => (window as any).__remoteFixture.setStatus('offline'))
  await page.getByText('Connection to your PC lost', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Pair a browser', exact: true }).count(), 1)
  await page.getByRole('button', { name: 'Pair a browser', exact: true }).click()
  await page.getByLabel('Pairing code', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).__remoteFixture.events.some((event: any) => event.kind === 'cancel')), true)
})

test('a lost connection offers recovery without claiming the PC is off or access was revoked', async t => {
  const { page } = await mount(t, { status: 'offline' })
  const title = await page.getByRole('dialog').getByRole('heading').innerText()
  assert.equal(title, 'Connection to your PC lost')
  assert.equal(await page.getByText('Check that Codevalanche is open on your PC. If access was removed, pair this browser again.', { exact: true }).count(), 1)
  await page.evaluate(() => (window as any).__remoteFixture.setStatus('revoked'))
  await page.getByText('Browser access has ended. Pair again and approve the new request on your PC.', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Check again', exact: true }).count(), 0)
  await page.getByLabel('Pairing code', { exact: true }).waitFor()
})

test('revocation during a history refresh does not suggest retrying an unavailable service', async t => {
  const { page } = await mount(t, { textDelta: true })
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').waitFor()
  await page.evaluate(() => {
    const fixture = (window as any).__remoteFixture
    fixture.delta = () => {
      fixture.setStatus('revoked')
      throw Error('web_remote_access_ended')
    }
  })
  await page.clock.runFor(5_100)
  await page.getByText('Browser access has ended. Pair again and approve the new request on your PC.', { exact: true }).waitFor()
  assert.equal(await page.getByText('Web remote is unavailable. Try again later.', { exact: true }).count(), 0)
  assert.equal(await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').count(), 0)
})

test('pairing errors distinguish a wrong code, expiry and rate limits while keeping unknown provider details private', async t => {
  for (const [pairError, expected] of [['web_remote_pairing_invalid', 'Web remote is unavailable. Try again later.'], ['web_remote_pairing_expired', 'Pairing expired. Make a new code on your PC.'], ['web_remote_code_invalid', 'That code is wrong or has expired. Make a new code on your PC.'], ['web_remote_rate_limited', 'Too many requests. Wait a minute before trying again.']]) {
    const { page } = await mount(t, { status: 'unpaired', pairError })
    await page.getByLabel('Pairing code', { exact: true }).fill('K7Q4-9XMP')
    await page.getByRole('button', { name: 'Connect', exact: true }).click()
    assert.equal(await page.getByRole('alert').textContent(), expected)
    assert.equal((await page.getByRole('dialog').innerText()).includes(pairError!), false)
  }
})

test('an uncertain reply is never retried automatically and requires checking the conversation before another send', async t => {
  const { page } = await mount(t, { failSend: true })
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').click()
  await page.getByLabel('Describe project changes', { exact: true }).fill('A message whose receipt is unknown.')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await page.getByText('The PC has not confirmed this message. Check the conversation before sending it again.', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Send message', exact: true }).count(), 0)
  await page.clock.runFor(10_100)
  assert.equal(await page.evaluate(() => (window as any).__remoteFixture.requests.filter((request: any) => request.method === 'POST').length), 1)
  await page.evaluate(() => (window as any).__remoteFixture.setStatus('offline'))
  await page.getByText('Connection to your PC lost', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Check again', exact: true }).click()
  await page.getByRole('button', { name: 'Check again', exact: true }).waitFor()
  assert.equal(await page.getByText('The PC has not confirmed this message. Check the conversation before sending it again.', { exact: true }).count(), 1)
  await page.getByRole('button', { name: 'Check again', exact: true }).click()
  // Sending the same unconfirmed message again names the same command; a new message a new one.
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await page.getByText('The PC has not confirmed this message. Check the conversation before sending it again.', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Check again', exact: true }).click()
  await page.getByLabel('Describe project changes', { exact: true }).fill('Explicit follow-up after checking the conversation.')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await page.getByText('The PC has not confirmed this message. Check the conversation before sending it again.', { exact: true }).waitFor()
  const ids = await page.evaluate(() => (window as any).__remoteFixture.requests.filter((request: any) => request.method === 'POST').map((request: any) => request.body.commandId))
  assert.equal(ids.length, 3)
  assert.match(ids[0], /^cmd_/)
  assert.equal(ids[1], ids[0], 'the resend of the same message is the same command')
  assert.notEqual(ids[2], ids[0], 'another message is another command')
})

test('logout always invokes account revocation after browser access ends', async t => {
  const { page } = await mount(t)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await page.getByLabel('Email', { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => (window as any).__remoteFixture.events), [{ kind: 'client-sign-out' }, { kind: 'account-sign-out' }])
})

test('the OAuth callback is captured once and scrubbed synchronously before any asynchronous auth work', async () => {
  assert.equal(existsSync(new URL('../web-remote/ui/callback.ts', import.meta.url)), true, 'OAuth callback capture is missing')
  const { takeWebRemoteOAuthCallback } = await import('../web-remote/ui/callback.ts')
  const original = 'https://viewer.invalid/oauth/callback?state=fixture-state&code=fixture-code'
  const changes: unknown[][] = []
  const callback = takeWebRemoteOAuthCallback({ href: original, pathname: '/oauth/callback', search: '?state=fixture-state&code=fixture-code', hash: '' }, { replaceState: (...args: unknown[]) => changes.push(args) })
  assert.equal(callback, original)
  assert.deepEqual(changes, [[null, '', '/']])
})


test('only the exact live turn can be stopped and an accepted request does not claim it has stopped', async t => {
  const { page } = await mount(t, { active: 'mine' })
  await page.getByRole('heading', { name: 'Website', exact: true }).waitFor()
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').click()
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  await stop.click()
  await page.getByText('Stop requested. Waiting for the PC to confirm.', { exact: true }).waitFor()
  assert.equal(await stop.count(), 0)
  const writes = await page.evaluate(() => (window as any).__remoteFixture.requests.filter((r: any) => r.method === 'POST'))
  assert.equal(writes.length, 1)
  assert.equal(writes[0].path, '/companion/runs/run_1/cancel')
  assert.match(writes[0].body.commandId, /^cmd_[a-f0-9]{32}$/)
  assert.equal(writes[0].body.autoCancelIfSafe, false)
  await page.evaluate(() => { (window as any).__remoteFixture.ended = true })
  await page.clock.runFor(5_100)
  await page.getByLabel('Describe project changes', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as any).__remoteFixture.requests.filter((r: any) => r.method === 'POST').length), 1)
})

for (const lost of [true, false]) {
  test(`reconnecting preserves a ${lost ? 'lost' : 'confirmed'} Stop reply for the same turn only`, async t => {
    const { page } = await mount(t, { active: 'mine', failSend: lost })
    const row = page.locator('[data-codevalanche-sidebar-row="conversation-one"]')
    const stop = page.getByRole('button', { name: 'Stop', exact: true })
    const notice = page.getByText(lost ? 'Task status is unconfirmed.' : 'Stop requested. Waiting for the PC to confirm.', { exact: true })
    const commands = () => page.evaluate(() => (window as any).__remoteFixture.requests
      .filter((r: any) => r.method === 'POST').map((r: any) => r.body.commandId))
    await row.click()
    await stop.click()
    await notice.waitFor()
    await page.evaluate(() => (window as any).__remoteFixture.setStatus('offline'))
    await page.getByText('Connection to your PC lost', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Check again', exact: true }).click()
    await row.waitFor()
    await page.clock.runFor(5_100)
    const [original] = await commands()
    assert.match(original, /^cmd_[a-f0-9]{32}$/)
    assert.deepEqual(await commands(), [original], 'a reconnect must never cancel again')
    if (lost) {
      await stop.click()
      assert.deepEqual(await commands(), [original, original], 'a retry still names the original Stop')
    } else {
      assert.equal(await stop.count(), 0, 'an accepted Stop must wait for the PC')
    }
    await notice.waitFor()
    await page.evaluate(() => (window as any).__remoteFixture.setStatus('revoked'))
    await row.waitFor({ state: 'hidden' })
    await page.evaluate(() => (window as any).__remoteFixture.setStatus('connected'))
    await row.click()
    await stop.click()
    await notice.waitFor()
    assert.notEqual((await commands()).at(-1), original, 'a new pairing must never inherit the old command')
  })
}

test('a pending Stop cannot be retried after reconnect until the PC confirms the exact task is still running', async t => {
  const { page } = await mount(t, { active: 'mine', failSend: true })
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  const unknown = page.getByText('Task status is unconfirmed.', { exact: true })
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').click()
  await stop.click()
  await unknown.waitFor()
  await page.evaluate(() => {
    const fixture = (window as any).__remoteFixture
    fixture.runsUnavailable = true
    fixture.setStatus('offline')
  })
  await page.getByText('Connection to your PC lost', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Check again', exact: true }).click()
  await unknown.waitFor()
  assert.equal(await stop.count(), 0, 'a stale task does not authorize a retry')
  await page.evaluate(() => (window as any).__remoteFixture.runsUnavailable = false)
  await page.clock.runFor(5_100)
  await stop.waitFor()
  assert.equal(await page.evaluate(() => (window as any).__remoteFixture.requests.filter((r: any) => r.method === 'POST').length), 1)
})

test('the same run id reported for another conversation never offers Stop here', async t => {
  const { page } = await mount(t, { active: 'other' })
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').click()
  await page.clock.runFor(500)
  assert.equal(await page.getByRole('button', { name: 'Stop', exact: true }).count(), 0)
  assert.ok(await page.evaluate(() => (window as any).__remoteFixture.requests.some((r: any) => r.path === '/mirror/runs')))
})

test('browser-only builds can display and reject the matching request without a phone listener', async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      'lib/desktop/codevalancheFeatureFlagDefaults': 'module.exports = {phoneCompanion:false,webRemote:true}',
      'app/studio/_components/useCodevalanchePhoneCompanionFeature': 'exports.useCodevalanchePhoneCompanionEnabled=()=>false',
      'lib/localization/codevalancheLocalizationRuntime': 'exports.useCodevalancheLocalization=()=>({translator:{t:key=>key}})',
      'app/studio/_components/codevalancheWebRemoteOwnerClient': `
        window.ownerCommands=[]
        let pending=false
        exports.requestCodevalancheWebRemote=async command=>{
          window.ownerCommands.push(command?.action||"read")
          if(command) pending=command.action==="enable"
          const enabled=pending
          return {ok:true,state:{enabled,available:true,browsers:[],pending:enabled?[{requestId:"req_12",code:"012345",browser:"Safari",os:"macOS",expiresAt:Date.now()+60000}]:[],relay:enabled?"connected":"off"}}
        }
      `,
    },
    entry: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {CodevalancheWebRemoteApprovals} from '@/app/studio/_components/CodevalancheWebRemoteApprovals'
      import {mutateCodevalancheWebRemote} from '@/app/studio/_components/useCodevalancheWebRemoteStatus'
      const node=document.createElement('main')
      document.body.appendChild(node)
      createRoot(node).render(<><CodevalancheWebRemoteApprovals/><button onClick={()=>mutateCodevalancheWebRemote({action:'enable'})}>Pair</button></>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  const actions = () => page.evaluate(() => (window as unknown as { ownerCommands:string[] }).ownerCommands)
  await page.getByText('Pair', { exact:true }).waitFor()
  await page.clock.runFor(31_000)
  assert.deepEqual(await actions(), [], 'no routine reads before Enable')
  await page.getByText('Pair', { exact:true }).click()
  await page.getByText('Safari · macOS', { exact:true }).waitFor({ timeout: 3000 })
  await page.getByText('webRemote.deny', { exact:true }).filter({ visible:true }).first().click()
  await page.getByText('Safari · macOS', { exact:true }).waitFor({ state:'detached', timeout: 3000 })
  assert.equal((await actions()).filter(a=>a==='deny').length,1)
  assert.ok(!(await actions()).includes('approve'))
  assert.deepEqual(errors, [])
})

test('browser drafts follow their project during navigation and leave no text for the next pairing', async t => {
  const { page, errors } = await mount(t, { twoProjects: true })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.clock.runFor(500)
  const select = (name: string) => page.locator('[data-codevalanche-sidebar-row="conversation-' + name + '"]').click()
  const draft = page.getByLabel('Describe project changes', { exact: true })
  await select('one')
  await draft.fill('Private draft A')
  await select('two')
  assert.equal(await draft.inputValue(), '')
  await draft.fill('Private draft B')
  await select('one')
  assert.equal(await draft.inputValue(), 'Private draft A')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await select('two')
  assert.equal(await draft.inputValue(), 'Private draft B')
  await select('one')
  assert.equal(await draft.inputValue(), '')
  await page.evaluate(() => (window as any).__remoteFixture.setStatus('revoked'))
  await page.locator('[data-codevalanche-sidebar-row="conversation-one"]').waitFor({ state: 'detached' })
  await page.evaluate(() => (window as any).__remoteFixture.setStatus('connected'))
  await select('two')
  assert.equal(await draft.inputValue(), '')
  const sent = await page.evaluate(() => (window as any).__remoteFixture.requests.filter((r: any) => r.method === 'POST').map((r: any) => [r.body.conversationId, r.body.prompt]))
  assert.deepEqual(sent, [['conversation-one', 'Private draft A']])
  assert.deepEqual(errors, [])
})
