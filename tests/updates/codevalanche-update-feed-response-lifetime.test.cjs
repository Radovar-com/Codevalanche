const test=require('node:test');
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { createRequire } = require('node:module')
const { Readable } = require('node:stream')
const { BlockList, isIP } = require('node:net')
const repo = process.cwd()
const ts = createRequire(path.join(repo, 'package.json'))('typescript')
const abs = file => path.resolve(repo, file).replaceAll('\\', '/')
const sourceHashes = new Map()
const diskAccess = []
test.after(() => assert.deepEqual(diskAccess, [], 'the feed read touched no disk'))
const pump = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); await new Promise(setImmediate); for (let i = 0; i < 30; i++) await Promise.resolve() }
const feedUrl = 'https://synthetic.invalid/feed-dev.json'
function virtualClock() {
  let now = 0, sequence = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, delay) { const timer = { id: ++sequence, due: now + Number(delay), delay: Number(delay), fn, unref() { return this } }; timers.set(timer.id, timer); return timer },
    clearTimeout(timer) { timers.delete(timer?.id) },
    active: () => [...timers.values()].map(x => ({ due: x.due, delay: x.delay })),
    async advance(ms) {
      const target = now + ms
      for (;;) {
        const timer = [...timers.values()].sort((a, b) => a.due - b.due || a.id - b.id)[0]
        if (!timer || timer.due > target) break
        now = timer.due; timers.delete(timer.id); timer.fn(); await pump()
      }
      now = target; await pump()
    },
  }
}
function runtime({ status = 503, body = '{"error":"synthetic unavailable"}', declaredLength = undefined, transportFailure = false } = {}) {
  const clock = virtualClock(), modules = new Map(), responses = [], dispatches = []
  const deny = () => { throw new Error('live DNS/transport forbidden') }
  const context = vm.createContext({ console, URL, URLSearchParams, Response, Request, Headers, ReadableStream, TextEncoder, TextDecoder,
    AbortController, AbortSignal: { timeout(ms) { const controller = new AbortController(); clock.setTimeout(() => controller.abort(new DOMException('synthetic timed signal', 'TimeoutError')), ms); return controller.signal } },
    DOMException, Error, Buffer, Uint8Array, ArrayBuffer, FormData, Blob, structuredClone, process: { env: Object.freeze({}) },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  })
  // UPF E1 1.3: the remote kill switch reads this same feed document after the
  // signature check. It does no transport (node:dns/http/https stay denied for it
  // too); it touches disk only under CODEVALANCHE_DESKTOP_USER_DATA_DIR, which this
  // sandbox env does not set, so its node:fs is a recorder that must stay unused.
  // Wave 6 item 2: the signed gradual rollout is decided after the signature
  // check too. No transport; its node:fs (the installation id) is read only
  // when a feed carries a rollout, so here it stays the unused recorder as well.
  const actual = new Set(['lib/runtime/codevalancheOutboundHttpClient.ts', 'lib/runtime/codevalancheOutboundHttpError.ts', 'lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts', 'lib/desktop/updates/codevalancheDesktopUpdateStatus.ts', 'lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts', 'lib/desktop/codevalancheDesktopRemoteKillSwitch.ts', 'lib/desktop/updates/codevalancheDesktopUpdateRollout.ts',
    'lib/config/environment.ts', 'lib/config/environmentKeys.ts', 'lib/errors/applicationError.ts', 'lib/desktop/codevalancheDesktopUpdateErrors.ts',
    // The environment schema's typed error: one class, no imports.
    'lib/config/configErrors.ts',
    'lib/isRecord.ts',
    // W6-K1: the kill switch reads its known feature ids from this pure-data registry (no node: imports).
    'lib/desktop/codevalancheRemoteFeatureRegistry.ts'].map(abs))
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports
    assert.ok(actual.has(file), 'unapproved source: ' + file)
    const source = fs.readFileSync(file, 'utf8')
    sourceHashes.set(file, crypto.createHash('sha256').update(source).digest('hex'))
    let code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText
    if (file.endsWith('/codevalancheOutboundHttpClient.ts')) code += '\nexports.__policiesForInspection = DEFAULT_POLICIES;'
    const module = { exports: {} }; modules.set(file, module)
    function dependency(name) {
      // Validate the sandbox's empty environment with the real schema. Zod is
      // pure here; the application logger alone is replaced by an inert sink
      // so this transport-lifetime test cannot open a log file or profile.
      if (name === 'zod') return createRequire(path.join(repo, 'package.json'))('zod')
      const resolved = path.resolve(path.dirname(file), name).replaceAll('\\', '/')
      if (resolved === abs('lib/observability/logger.ts')) return { createLogger: () => ({ warn() {} }) }
      // The kill switch and the rollout persist through the durable file layer;
      // like node:fs, any use of it here is recorded as disk access, which must stay none.
      if (resolved === abs('desktop/bridge/durable-file-io.mjs')) return new Proxy({}, { get(_, key) { return (...args) => { diskAccess.push(String(key)); throw new Error('disk forbidden in the feed lifetime sandbox') } } })
      if (name === 'node:dns') return { promises: { lookup: deny } }
      if (name === 'node:http' || name === 'node:https') return { request: deny }
      if (name === 'node:net') return { BlockList, isIP }
      if (name === 'node:stream') return { Readable }
      // S2-UPDATE: feed signature verification (local Ed25519, no transport).
      if (name === 'node:crypto') return crypto
      if (name === 'node:path') return path
      if (name === 'node:fs') return new Proxy({}, { get(_, key) { return (...args) => { diskAccess.push(String(key)); throw new Error('disk forbidden in the feed lifetime sandbox') } } })
      return load(resolved)
    }
    vm.runInContext('(function(require,module,exports){\n' + code + '\n})', context, { filename: file })(dependency, module, module.exports)
    return module.exports
  }
  const http = load(abs('lib/runtime/codevalancheOutboundHttpClient.ts'))
  const feed = load(abs('lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts'))
  const client = http.createCodevalancheOutboundHttpClient({ resolve: async () => [{ address: '93.184.216.34', family: 4 }], dispatch: async plan => {
    const isFeed = plan.url.pathname === '/feed-dev.json'
    dispatches.push({ path: plan.url.pathname, at: clock.now() })
    if (isFeed && transportFailure) throw new Error('synthetic transport failure')
    const responseStatus = isFeed ? status : 204
    const responseBody = isFeed ? body : null
    const headers = declaredLength === null ? {} : { 'content-length': String(declaredLength ?? Buffer.byteLength(responseBody || '')) }
    const payload = responseBody === '' ? new ReadableStream({ start(controller) { controller.close() } }) : responseBody
    const response = new Response(payload, { status: responseStatus, headers })
    responses.push(response)
    return response
  } })
  const fetch = http.createCodevalancheOutboundFetch('artifact_download', client)
  const candidate = () => feed.fetchCodevalancheDesktopUpdateCandidate({ feedUrl, currentVersion: '0.1.0', expectedChannel: 'dev', signerPins: null, feedFetch: fetch })
  return { http, feed, client, fetch, candidate, clock, dispatches, responses }
}
const refusal = async promise => { try { await promise; return { ok: true } } catch (e) { return { ok: false, code: e.code || null, message: e.message } } }
test('HTTP01 two refused candidate bodies release artifact_download before subsequent consumers',async()=>{
  const rt=runtime()
  for(let i=0;i<2;i++)assert.equal((await refusal(rt.candidate())).code,'update_feed_unreachable')
  await pump();assert.equal(rt.clock.active().length,0,'non-2xx cleanup cannot wait for idle60s')
  for(let i=0;i<2;i++)assert.equal((await refusal(rt.candidate())).code,'update_feed_unreachable')
  await rt.fetch('https://synthetic.invalid/ordinary')
  assert.equal(rt.dispatches.length,5);assert.equal(rt.clock.now(),0);assert.equal(rt.clock.active().length,0)
})
test('healthy feed consumed JSON, oversize cancel, empty HTTP refusal and transport failure release slots',async()=>{
  for(const options of [{status:200,body:'{"fixture":true}'},{status:200,declaredLength:300*1024},{body:''},{transportFailure:true}]){
    const rt=runtime(options)
    for(let i=0;i<8;i++){
      const result=await refusal(rt.feed.fetchCodevalancheDesktopUpdateFeedDocument({feedUrl,feedFetch:rt.fetch}))
      assert.equal(result.ok,options.status===200&&options.declaredLength===undefined)
    }
    await pump();assert.equal(rt.dispatches.length,8);assert.equal(rt.clock.active().length,0)
  }
})

test('HTTP01 status reader cleans refused bodies before six seconds while preserving its six-second deadline',async()=>{
  const rt=runtime(),read=rt.feed.createCodevalancheDesktopUpdateStatusFeedReader({feedFetch:rt.fetch})
  assert.equal(await read(feedUrl),null);assert.equal(await read(feedUrl),null)
  let released=false
  const next=rt.fetch('https://synthetic.invalid/ordinary').then(()=>{released=true})
  await pump();assert.equal(released,true);await next
  assert.equal(rt.clock.now(),0);assert.equal(rt.dispatches.length,3)
  assert.ok(rt.clock.active().every(timer=>timer.delay===6000),'only the status signals own deadlines remain, with no body/lease timer')
  await rt.clock.advance(6000);assert.equal(rt.clock.active().length,0)
  const hung=runtime(),deadlineRead=hung.feed.createCodevalancheDesktopUpdateStatusFeedReader({feedFetch:async(_url,init)=>new Promise((_resolve,reject)=>{init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true})})})
  let value='pending';const pending=deadlineRead(feedUrl).then(result=>{value=result})
  await pump();await hung.clock.advance(5999);assert.equal(value,'pending')
  await hung.clock.advance(1);await pending;assert.equal(value,null);assert.equal(hung.clock.active().length,0)
})
