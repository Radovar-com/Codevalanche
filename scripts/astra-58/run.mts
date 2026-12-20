import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { expect } from '@playwright/test'
import { startSession } from './session.mjs'
import { installDesktopFixture } from './bridges.mjs'
import { installFakeAgent, installDeterministicCatalog, longMessage } from './fake-agent.mts'
import { snapshot, processMemory } from './measure.mjs'
import { installStreamAccounting } from './streams.mjs'
import { verifyAnswer } from './answer-proof.mts'
import { checkBudget } from './budget.mjs'

const args = new Map(process.argv.slice(2).map(arg => { const [key, ...value] = arg.replace(/^--/u, '').split('='); return [key, value.join('=') || '1'] }))
const profile = args.get('profile') ?? 'short'
assert.ok(['short', 'eight-hour', 'smoke'].includes(profile))
const messages = profile === 'smoke' ? 4 : profile === 'short' ? 100 : 200
const durationMs = profile === 'short' ? 600000 : 0
const logicalMs = profile === 'smoke' ? 600000 : 8 * 3600000
const label = args.get('label') ?? profile
assert.match(label, /^[a-z0-9-]+$/u)
const output = path.resolve('test-results', `astra-58-${label}`)
const s = await startSession(output), { page, cdp, node } = s
const samples: any[] = [], snapshots: any[] = [], errors: string[] = []
const operations = { files: 0, git: 0, browser: 0, terminal: 0, conversations: 0, themes: 0, images: 0 }
let navigations = 0, logicalElapsedMs = 0
const realStart = performance.now()
const evidence: any = { schema: 'astra-58.v1', profile, label, revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), buildId: (await readFile('.next/BUILD_ID','utf8')).trim(), nodeVersion: process.version, logicalMs, requestedMessages: messages, samples, snapshots, operations, errors, status: 'RUNNING' }
const save = () => writeFile(path.join(output, 'memory.json'), JSON.stringify(evidence, null, 2) + '\n')
page.on('console', message => { if(message.type()==='error' && /TypeError|ReferenceError|Minified React error/u.test(message.text())) errors.push(message.text().slice(0,1200)) })
page.on('pageerror', error => errors.push(error.message))
page.on('request', request => { if (request.isNavigationRequest() && request.resourceType()==='document' && request.frame()===page.mainFrame()) navigations++ })
page.setDefaultTimeout(15000)
let fake: Awaited<ReturnType<typeof installFakeAgent>>
async function sample(cycle: number, phase = 'cycle') {
  await cdp.send('HeapProfiler.collectGarbage')
  await node.send('HeapProfiler.collectGarbage')
  const heap = await cdp.send('Runtime.getHeapUsage')
  const memory = await node.send('Runtime.evaluate', { expression: 'JSON.stringify({memory:process.memoryUsage(),resources:process.getActiveResourcesInfo()})', returnByValue: true })
  const server = JSON.parse(memory.result.value)
  const tree = processMemory([s.serverPid, s.browserPid])
  const nativeRssBytes = tree.processes.filter(p => !/^(node|next-server)/u.test(p.name)).reduce((sum,p) => sum+p.rssBytes,0)
  const measured = { cycle, phase, realElapsedMs: Math.round(performance.now()-realStart), logicalElapsedMs, heapBytes: heap.usedSize, nodeHeapBytes: server.memory.heapUsed,
    node: server, nodeRssBytes:server.memory.rss, nodeExternalBytes:server.memory.external, nodeArrayBufferBytes:server.memory.arrayBuffers, nativeRssBytes, processes: tree, attachedDomNodes: await page.locator('*').count(), dom: await cdp.send('Memory.getDOMCounters'), terminal: await page.evaluate(() => (globalThis as any).__astra58Terminal.stats()), streams: await page.evaluate(()=>(globalThis as any).__astra58Streams.stats()), activeStreams: await page.evaluate(()=>(globalThis as any).__astra58Streams.stats().activeBodies), openReaders: await page.evaluate(()=>(globalThis as any).__astra58Streams.stats().openReaders) }
  samples.push(measured)
  await save()
  console.log(JSON.stringify({ cycle, phase, heapMiB: +(heap.usedSize/1048576).toFixed(2), nodeMiB: +(server.memory.heapUsed/1048576).toFixed(2), listeners: measured.dom.jsEventListeners }))
}
async function takeSnapshots(phase: string) {
  snapshots.push({phase, browser:await snapshot(cdp,path.join(output, `${phase}-chromium.heapsnapshot.gz`)), node:await snapshot(node,path.join(output, `${phase}-node.heapsnapshot.gz`))})
  await save()
}
async function pane(kind: string, open: boolean) {
  const button = page.getByTestId(`codevalanche-pane-bar-${kind}`)
  if ((await button.getAttribute('aria-pressed') === 'true') !== open) await button.click()
  if(open) await expect(page.getByTestId(`codevalanche-pane-${kind}`)).toBeVisible()
  else await expect(page.getByTestId(`codevalanche-pane-${kind}`)).toHaveCount(0)
}
async function exercise(index: number) {
  const kind = ['files','changes','browser','terminal'][index%4]!
  await pane(kind, true)
  const panel = page.getByTestId(`codevalanche-pane-${kind}`)
  if(kind === 'files') {
    const name = `sample-${index%12}.ts`
    await panel.getByText(name,{exact:true}).first().click()
    await expect(panel.getByRole('textbox', { name: `Code editor for ${name}`, exact:true })).toBeVisible()
    await panel.getByRole('button',{name:`Close ${name}`,exact:true}).click()
    operations.files++
  } else if(kind === 'changes') {
    await expect(page.getByTestId('git-changes-panel')).toBeVisible()
    await page.getByTestId('git-change-open-unstaged:sample-0.ts').click()
    await expect(panel).toContainText('changed')
    operations.git++
  } else if(kind === 'browser') {
    await page.getByTestId('codevalanche-browser-new-tab').click()
    await panel.getByRole('button',{name:'Close tab: New tab',exact:true}).last().click()
    operations.browser++
  } else {
    await expect(page.getByTestId('codevalanche-studio-pty-viewport')).toBeVisible()
    await page.getByTestId('codevalanche-studio-pty-viewport').click()
    await page.keyboard.type('echo deterministic\r')
    await page.getByTestId('codevalanche-studio-pty-more').click()
    await page.getByRole('menuitem',{name:/^Close /u}).click()
    await expect.poll(() => page.evaluate(() => (globalThis as any).__astra58Terminal.stats().sessions)).toBe(0)
    operations.terminal++
  }
  await pane(kind, false)
  // Exercise the appearance runtime's cross-window preference path.
  const theme = index%2 ? 'light' : 'dark'
  await page.evaluate(theme => {localStorage.setItem('theme',theme); window.dispatchEvent(new StorageEvent('storage',{key:'theme',newValue:theme,storageArea:localStorage}))},theme)
  await expect(page.locator('html')).toHaveAttribute('data-theme-variant',theme)
  operations.themes++
}
try {
  await page.addInitScript(installDesktopFixture)
  await page.addInitScript(installStreamAccounting)
  await installDeterministicCatalog(page)
  fake = await installFakeAgent(page)
  // No remote image request leaves the test. A 16x16 raster exercises decode/layout.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGNwaDjwnxLMMGrAqAGjBgwXAwAJj38fXDYR2wAAAABJRU5ErkJggg==', 'base64')
  await page.route('**/api/codevalanche-desktop/image-proxy?*', route => new URL(route.request().url()).searchParams.get('url')?.endsWith('/favicon.ico') ? route.fulfill({status:404,body:''}) : route.fulfill({contentType:'image/png',body:png}))
  await page.route(url => !['127.0.0.1','localhost'].includes(url.hostname), route => route.abort())
  await page.goto(`${s.baseURL}/studio?workspaceId=${s.workspace.id}&conversationId=${s.conversations[0].id}`)
  await expect(page.locator('#codevalanche-agent-composer textarea')).toBeEnabled()
  // Warm all lazy panel modules before taking the reference sample.
  for(let n=0;n<4;n++) await exercise(n)
  await page.clock.fastForward(5000)
  await takeSnapshots('start')
  await sample(0,'start')
  for(let n=1;n<=messages;n++) {
    if(n>1 && (n-1)%10===0) {
      const conversation = s.conversations[Math.floor((n-1)/10)%s.conversations.length]
      await page.locator(`a[href*="conversationId=${conversation.id}"]`).first().click()
      await expect(page).toHaveURL(new RegExp(`conversationId=${conversation.id}`))
      operations.conversations++
    }
    const prompt = `ASTRA58-PROMPT-${n}\n` + longMessage(n)
    await page.locator('#codevalanche-agent-composer textarea').fill(prompt)
    await page.locator('#codevalanche-agent-composer textarea').press('Enter')
    await expect.poll(()=>fake.stats().messages).toBe(n)
    await expect(page.getByRole('button',{name:'Stop generating',exact:true})).toHaveCount(0)
    await verifyAnswer(page,n)
    operations.images++
    await exercise(n)
    await expect(page.getByRole('alert', {name:'Studio hit a recoverable error.'})).toHaveCount(0)
    await page.clock.fastForward(Math.round(logicalMs/messages))
    logicalElapsedMs = Math.round(n*logicalMs/messages)
    if(n%25===0 || n===messages || n===Math.floor(messages/2)) await sample(n)
    if(n===Math.floor(messages/2)) await takeSnapshots('middle')
    if(durationMs>0) { const wait=realStart + n*durationMs/messages - performance.now(); if(wait>0) await new Promise(resolve=>setTimeout(resolve,wait)) }
  }
  // Return to the reference conversation with panels closed and let delayed work settle.
  await page.locator(`a[href*="conversationId=${s.conversations[0].id}"]`).first().click()
  await page.clock.fastForward(120000)
  await new Promise(resolve=>setTimeout(resolve,2000))
  await sample(messages,'final')
  await takeSnapshots('final')
  evidence.fake=fake.stats(); evidence.mainDocumentNavigations=navigations; evidence.realElapsedMs=Math.round(performance.now()-realStart)
  assert.equal(navigations,1,'the session must never reload')
  assert.equal(fake.stats().messages,messages)
  assert.equal(fake.stats().streams,messages)
  assert.equal(samples.at(-1).streams.responses,messages,'all answers must use actual SSE responses')
  assert.equal(errors.length,0,errors.join('\n'))
  const budget = JSON.parse(await readFile(new URL('./thresholds.json',import.meta.url),'utf8'))
  evidence.budget=budget
  evidence.failures=checkBudget(samples[0],samples.at(-1),budget)
  if(args.has('record')) evidence.status='RECORDED'
  else { assert.deepEqual(evidence.failures,[]); evidence.status='PASS' }
} catch(error) {
  evidence.status='FAIL'; evidence.failure=String(error); evidence.fake=fake?.stats(); evidence.visibleAnswers=await page.locator('.cv-response-body').evaluateAll(nodes=>nodes.map(node=>node.textContent?.slice(0,180))).catch(()=>[]); await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{})
  throw error
} finally { await save(); await s.close() }
