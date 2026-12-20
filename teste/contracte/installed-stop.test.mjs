import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { InstalledApp } from '../lib/installed-app.ts'

test('main process exit alone does not finish stop while its owned browser is connected', async () => {
  // Only the external process/CDP boundary is scripted; exercise real stop().
  const app = new InstalledApp('C:\\test\\Codevalanche.exe', 'C:\\test\\creator-desktop-test', 'stop-fixture', 'a'.repeat(64))
  app.child = { exitCode: 0, signalCode: null }
  app.waitForOwnedWebViewExit = async () => {}
  const browser = new EventEmitter()
  let connected = true
  browser.isConnected = () => connected
  app.browser = browser
  let finished = false
  const stopped = app.stop().then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  const premature = finished
  connected = false
  browser.emit('disconnected')
  await stopped
  assert.equal(premature, false, 'restart/reset must wait for the owned browser to release its profile')
  assert.equal(finished, true)
  assert.equal(browser.listenerCount('disconnected'), 0)
})

for (const terminalCode of [0, 17]) test(`stop confirms quit and preserves the actual exit code ${terminalCode}`,async t=>{
 const app=new InstalledApp('C:\\Contract\\Codevalanche.exe','C:\\Contract\\creator-desktop-test','quit-contract','a'.repeat(64));
 const child=new EventEmitter();Object.assign(child,{pid:42,exitCode:null,signalCode:null});let visible=false,clicks=0,kills=0;
 child.kill=()=>{kills++;child.exitCode=1;child.emit('exit',1,null);return true};app.child=child;
 const browser=new EventEmitter();browser.isConnected=()=>false;app.browser=browser;
 app.waitForOwnedWebViewExit=async()=>{};
 app.pulse=async()=>({pid:42,testMode:true,profile:'creator-desktop-test'});
 const confirm={click:async()=>{assert.equal(visible,true);clicks++;visible=false;child.exitCode=terminalCode;child.emit('exit',terminalCode,null)}};
 const dialog={isVisible:async()=>visible,waitFor:async()=>{assert.equal(visible,true)},getByTestId:id=>{assert.equal(id,'codevalanche-restart-confirmation-confirm');return confirm}};
 app.page={isClosed:()=>false,evaluate:async()=>{visible=true},getByTestId:id=>{assert.equal(id,'codevalanche-restart-confirmation');return dialog}};
 t.mock.timers.enable({apis:['Date','setTimeout']});
 const stop=app.stop();const result=stop.then(()=>({ok:true}),error=>({ok:false,message:error.message}));
 await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(30001);
 const outcome=await result;assert.equal(outcome.ok,terminalCode===0,JSON.stringify(outcome));
 if(terminalCode!==0)assert.match(outcome.message,/anormal/u);
 assert.equal(clicks,1);assert.equal(kills,0);assert.equal(child.exitCode,terminalCode);
});

function exitedApp() {
  const app = new InstalledApp('C:\\Contract\\Codevalanche.exe', 'C:\\Contract\\creator-desktop-test', 'exit-contract', 'a'.repeat(64))
  app.child = { pid: 42, exitCode: 0, signalCode: null }
  app.browser = { isConnected: () => false }
  return app
}

const turn = () => new Promise(resolve => setImmediate(resolve))

test('restart stays parked after CDP disconnect until the owned WebView OS fence resolves', async () => {
  const app = exitedApp()
  const calls = []
  let release
  const osExit = new Promise(resolve => { release = resolve })
  app.waitForOwnedWebViewExit = () => { calls.push('os exit'); return osExit }
  app.start = async () => { calls.push('spawn') }

  const restarted = app.restart()
  await turn()
  const whileAlive = [...calls]
  release()
  await restarted

  assert.deepEqual(whileAlive, ['os exit'])
  assert.deepEqual(calls, ['os exit', 'spawn'])
})

test('crash recovery waits for CDP disconnect and then the owned WebView OS fence', async () => {
  const app = exitedApp()
  app.child.exitCode = 17
  const browser = new EventEmitter()
  let connected = true
  browser.isConnected = () => connected
  app.browser = browser

  const calls = []
  let release
  const osExit = new Promise(resolve => { release = resolve })
  app.waitForOwnedWebViewExit = () => { calls.push('os exit'); return osExit }
  app.start = async () => { calls.push('spawn') }

  const recovered = app.recoverAfterCrash()
  await turn()
  const beforeDisconnect = [...calls]
  connected = false
  browser.emit('disconnected')
  await turn()
  const whileAlive = [...calls]
  release()
  await recovered

  assert.deepEqual(beforeDisconnect, [])
  assert.deepEqual(whileAlive, ['os exit'])
  assert.deepEqual(calls, ['os exit', 'spawn'])
})

for (const method of ['restart', 'recoverAfterCrash']) {
  test(`${method} refuses another spawn if the OS exit fence times out`, async () => {
    const app = exitedApp()
    let spawned = false
    app.waitForOwnedWebViewExit = async () => { throw new Error('playlist_webview_exit_timeout') }
    app.start = async () => { spawned = true }

    await assert.rejects(app[method](), /playlist_webview_exit_timeout/u)
    assert.equal(spawned, false)
    assert.equal(app.child.pid, 42)
  })
}

test('the owned WebView fence uses the remaining shutdown deadline', async t => {
  const app = exitedApp()
  app.child.exitCode = null
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  app.pulse = async () => ({})
  app.page = { evaluate: async () => {} }
  app.waitForClose = async remaining => {
    assert.equal(remaining, 30_000)
    t.mock.timers.tick(1250)
    app.child.exitCode = 0
  }
  let observedDeadline
  app.waitForOwnedWebViewExit = async deadline => { observedDeadline = deadline }

  await app.stop()

  assert.equal(observedDeadline, now + 30_000)
  assert.equal(observedDeadline - Date.now(), 28_750)
})

test('the real OS fence requires the pre-close capture and caches only its successful drain', async () => {
  const app = exitedApp()
  const sent = []
  let release
  const drained = new Promise(resolve => { release = resolve })
  app.webViewObserver = {
    owner: app.child,
    process: { exitCode: null, stdin: { write: value => sent.push(JSON.parse(value)) } },
    drained,
    draining: false,
  }
  const fence = InstalledApp.prototype.waitForOwnedWebViewExit.call(app, Date.now() + 30_000)
  await turn()
  assert.equal(sent.length, 1)
  assert.equal(app.drainedWebViewOwner, null)
  release()
  await fence
  assert.equal(app.drainedWebViewOwner, app.child)
  await InstalledApp.prototype.waitForOwnedWebViewExit.call(app, Date.now() + 30_000)
  assert.equal(sent.length, 1)

  const unproved = exitedApp()
  await assert.rejects(InstalledApp.prototype.waitForOwnedWebViewExit.call(unproved, Date.now() + 30_000), /playlist_webview_owner_unproved/u)
  assert.equal(unproved.drainedWebViewOwner, null)
})

test('capture failure preserves the original error through the existing owned-main cleanup', async () => {
  const fs = await import('node:fs')
  const ts = (await import('typescript')).default
  const source = fs.readFileSync(new URL('../lib/installed-app.ts', import.meta.url), 'utf8')
  const ast = ts.createSourceFile('installed-app.ts', source, ts.ScriptTarget.Latest, true)
  const declaration = ast.statements.find(ts.isClassDeclaration)
  const start = declaration.members.find(member => member.name?.getText(ast) === 'start')
  const cleanup = start.body.statements.find(ts.isTryStatement).catchClause.block.getText(ast)
  const runCleanup = new Function('error', cleanup.slice(1, -1))
  let ownedKills = 0
  const owner = { kill: () => { ownedKills++ } }
  const failure = new Error('playlist_webview_ancestry_unproved')
  assert.throws(() => runCleanup.call({ child: owner, isRunning: () => true }, failure), error => error === failure)
  assert.equal(ownedKills, 1)
})
