/**
 * ONE SCENARIO, ACROSS THE SUBSYSTEMS THAT ALL TRY TO RECOVER AT ONCE.
 *
 * The owner's cross-cutting criterion (plan P3): the app comes back after sleep,
 * or after losing the network, and the session, the models, the permissions and
 * remote each start recovering. The individual lanes each proved their own half
 * — L1/F1 the session lifecycle, L4/F2 the caches and their generations, L6 the
 * voice leases and the beat, L2/F2 remote — but nobody drove ONE timeline
 * through all of them, so nothing pinned what happens when they collide.
 *
 * THIS FILE IS THE DRIVEN TIMELINE. It simulates, in the renderer that actually
 * holds the session lifecycle:
 *
 *   - a clock jump of 30 minutes and of 8 hours (a `Date.now` the page cannot
 *     distinguish from a suspend, which is exactly what a suspend looks like to
 *     a page: the wall clock moved and no script ran in between),
 *   - the network refused and then restored,
 *   - the three triggers a real wake fires — `visibilitychange`, `online` and
 *     `focus` — in the order Windows delivers them,
 *   - an account switch landing in the middle of the recovery.
 *
 * WHAT IT FOUND, AND WHY EACH ASSERTION IS HERE. Measured first, at
 * `c0cb79e0e`, by `scratchpad/p3-probe-session-wake.mts`; the numbers are in
 * `_build/plan-20260912/p3/measure-session-wake.json`:
 *
 *   1. The three wake triggers produced ONE session read — but only because
 *      `codevalancheSessionStore.ts` listened to `focus` alone and ignored the
 *      other two. The count was right for the wrong reason, and it is pinned
 *      here so that teaching the store about `online` (defect 2) cannot turn
 *      one wake into three reads.
 *   2. The network refused, then restored: the store published
 *      `temporarily-unavailable` and then made ZERO further reads. `online`
 *      fired and nothing listened; no retry was ever scheduled for an
 *      unavailability (the retry timer exists only on the refusal path). A
 *      window that never lost focus therefore stayed unconfirmed forever. That
 *      is the whole "lost the network and it came back" half of the scenario.
 *   3. A bare 401 — a 401 whose body names no reason, which is what the shell's
 *      proxy answers while the sidecar is still coming up — was counted as a
 *      strike, and the second strike published `revoked`. Two strikes 8 hours
 *      apart are not "consecutive", and a bare 401 is not a confirmed
 *      revocation: `sessionVerificationOutcome.ts:24-28` states the law for the
 *      server ("A TRANSPORT EXCEPTION IS NEVER A REVOCATION… the unknown case
 *      must fail towards 'we could not establish authority'") and the client
 *      broke it at `codevalancheSessionStore.ts:216-221`.
 *
 * The account-switch and abandoned-read assertions passed at `c0cb79e0e`; they
 * are here because the criterion is cross-cutting and a fix to one of the three
 * defects above must not cost them. Their mutation checks are in
 * `tests/codevalanche-wake-guard-mutations.test.mts`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { chromium, type Browser, type Page } from 'playwright'

const require = createRequire(import.meta.url)

const transpile = (value: string) => ts.transpileModule(value, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText

/**
 * The timeline driver, as it runs inside the page.
 *
 * `Date.now` is replaced BEFORE the store's module body runs, so a jump is
 * indistinguishable from a suspend: the clock moved and no script of ours ran.
 * `fetch` records every request with the driven timestamp, so "how many reads
 * did one wake cost" is a count and not an impression.
 */
const TIMELINE_ENTRY = `
import {
  subscribeToCodevalancheSession,
  getCodevalancheSessionSnapshot,
  announceCodevalancheSessionSignOut,
  beginCodevalancheSessionBoundRequest,
  mayCodevalancheSessionBoundRequestPublish,
} from './store.js';
import { abortCodevalancheWakeSlotsForTesting } from './wake.js';

const reads = [];
const frames = [];
let mode = 'ok';
let identity = { tenantId: 't-a', userId: 'user-a', email: 'a@example.com' };
const held = [];
let holding = false;
const nativeListeners = new Set();

window.codevalancheDesktop = { accountAuth: { onState(fn) { nativeListeners.add(fn); return () => nativeListeners.delete(fn); } } };

function answer() {
  if (mode === 'refused') return { throw: new TypeError('Failed to fetch') };
  if (mode === '401-bare') return { body: { ok: false }, status: 401 };
  if (mode === '401-revoked') return { body: { ok: false, reasons: ['central-account-session-revoked'] }, status: 401 };
  if (mode === '503-named') return { body: { ok: false, reasons: ['central-account-unavailable'] }, status: 503 };
  return { body: { ok: true, session: identity }, status: 200 };
}

window.fetch = (url, init) => {
  const record = { url: String(url), at: Date.now(), mode, aborted: false, settled: false, signal: init && init.signal ? init.signal : null };
  reads.push(record);
  if (init && init.signal) init.signal.addEventListener('abort', () => { record.aborted = true; });
  const deliver = () => {
    record.settled = true;
    const a = answer();
    if (a.throw) return Promise.reject(a.throw);
    return Promise.resolve(new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } }));
  };
  if (holding) return new Promise((resolve, reject) => held.push(() => deliver().then(resolve, reject)));
  return deliver();
};

subscribeToCodevalancheSession(() => {
  const s = getCodevalancheSessionSnapshot();
  frames.push({ status: s.status, authorized: s.authorized, gen: s.sessionGeneration, user: s.session ? s.session.userId : null, at: Date.now() });
});

/** A surface that started work under whatever session was committed then. */
let boundTicket = null;

window.timeline = {
  setMode(v) { mode = v; },
  setIdentity(v) { identity = v; },
  emitNative(phase) { nativeListeners.forEach(fn => fn({ phase })); },
  hold(v) { holding = v; },
  releaseHeld() { const q = held.splice(0); q.forEach(fn => fn()); return q.length; },
  heldCount() { return held.length; },
  reads() { return reads.slice(); },
  readCount() { return reads.length; },
  clearReads() { reads.length = 0; },
  frames() { return frames.slice(); },
  snapshot() {
    const s = getCodevalancheSessionSnapshot();
    return { status: s.status, authorized: s.authorized, gen: s.sessionGeneration, user: s.session ? s.session.userId : null, errorKind: s.errorKind };
  },
  announceSignOut() { announceCodevalancheSessionSignOut(); },
  beginBound() { boundTicket = beginCodevalancheSessionBoundRequest(); },
  mayBoundPublish() { return boundTicket !== null && mayCodevalancheSessionBoundRequestPublish(boundTicket); },
  /** The three events a Windows resume delivers, in that order. */
  wake() {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
  },
  focusOnly() { window.dispatchEvent(new Event('focus')); },
  onlineOnly() { window.dispatchEvent(new Event('online')); },
  /** Cancels every signal the wake handed out, the way the slot deadline does. */
  abortWakeSlots() { return abortCodevalancheWakeSlotsForTesting(); },
  /** How many distinct AbortSignals the recorded reads were given. */
  controllersPerRead() { return new Set(reads.map(r => r.signal)).size; },
};
`

/**
 * Bundles the REAL session lifecycle with a driven clock. The clock shim is
 * prepended to the bundle so it is installed before the store's module body
 * evaluates, and `__jump` moves it the way a suspend does.
 */
async function buildTimelineBundle(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  const rewrite = (value: string) => value
    .replace(/\.\/codevalancheSessionStore\.ts/g, './store.js')
    .replace(/\.\/sessionVerificationOutcome\.ts/g, './outcome.js')
    .replace(/\.\.\/\.\.\/ui\/codevalancheWakeSignal\.ts/g, './wake.js')
    // P07: the store builds its address from the generated route catalog.
    .replace(/\.\.\/\.\.\/generated\/contracts\/workspace-routes\/index\.ts/g, './routes.js')
    .replace(/\.\.\/\.\.\/generated\/contracts\/account-state-view\.ts/g, './account.js')
  await writeFile(path.join(dir, 'store.js'), rewrite(transpile(await readFile('lib/codevalanche/session/codevalancheSessionStore.ts', 'utf8'))))
  await writeFile(path.join(dir, 'outcome.js'), rewrite(transpile(await readFile('lib/codevalanche/session/sessionVerificationOutcome.ts', 'utf8'))))
  await writeFile(path.join(dir, 'wake.js'), rewrite(transpile(await readFile('lib/ui/codevalancheWakeSignal.ts', 'utf8'))))
  await writeFile(path.join(dir, 'routes.js'), rewrite(transpile(await readFile('lib/generated/contracts/workspace-routes/index.ts', 'utf8'))))
  await writeFile(path.join(dir, 'account.js'), rewrite(transpile(await readFile('lib/generated/contracts/account-state-view.ts', 'utf8'))))
  await writeFile(path.join(dir, 'entry.js'), TIMELINE_ENTRY)
  const webpack = require('next/dist/compiled/webpack/webpack')
  await new Promise<void>((resolve, reject) => webpack.webpack(
    { mode: 'development', devtool: false, target: 'web', entry: path.join(dir, 'entry.js'), output: { path: dir, filename: 'bundle.js' } },
    (error: Error | null, stats: { hasErrors(): boolean; toString(): string }) => {
      if (error || stats.hasErrors()) reject(error || new Error(stats.toString())); else resolve()
    },
  ))
  return path.join(dir, 'bundle.js')
}

const CLOCK_SHIM = `
(() => {
  const realNow = Date.now.bind(Date);
  let offset = 0;
  Date.now = () => realNow() + offset;
  window.__clock = { jump(ms) { offset += ms; }, offset() { return offset; } };
})();
`

type Fixture = { browser: Browser; page: Page }

async function openTimeline(bundle: string): Promise<Fixture> {
  const browser = await chromium.launch({ headless: true, args: ['--disable-gpu', '--disable-gpu-shader-disk-cache'] })
  const page = await browser.newPage()
  await page.clock.install()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: CLOCK_SHIM })
  await page.addScriptTag({ path: bundle })
  await page.waitForFunction(() => (window as unknown as { timeline: { snapshot(): { status: string } } }).timeline.snapshot().status === 'authenticated')
  assert.deepEqual(errors, [], 'the timeline page must not raise')
  return { browser, page }
}

const snapshot = (page: Page) => page.evaluate(() => (window as any).timeline.snapshot())
const readCount = (page: Page) => page.evaluate(() => (window as any).timeline.readCount())
const clearReads = (page: Page) => page.evaluate(() => { (window as any).timeline.clearReads() })
const drive = (page: Page, body: string) => page.evaluate(`(() => { const t = window.timeline; const c = window.__clock; ${body} })()`)

let BUNDLE = ''
test.before(async () => {
  BUNDLE = await buildTimelineBundle(path.resolve('scratchpad/wake-reconnect-timeline'))
})

test('a wake that fires visibility, online and focus costs one session re-read', async () => {
  const { browser, page } = await openTimeline(BUNDLE)
  try {
    await clearReads(page)
    // Thirty minutes of suspend, then the three events Windows delivers.
    await drive(page, 'c.jump(30 * 60_000); t.wake();')
    await page.clock.runFor(400)
    assert.equal(
      await readCount(page),
      1,
      'one wake must produce one session read: three triggers are one wake, not three',
    )
    assert.equal((await snapshot(page)).status, 'authenticated')

    // And again after eight hours, to show the count does not depend on how
    // long the machine was away.
    await clearReads(page)
    await drive(page, 'c.jump(8 * 60 * 60_000); t.wake();')
    await page.clock.runFor(400)
    assert.equal(await readCount(page), 1, 'an eight-hour suspend is still one wake')
  } finally {
    await browser.close()
  }
})

test('the network coming back is itself a recovery trigger, with no focus event to help', async () => {
  const { browser, page } = await openTimeline(BUNDLE)
  try {
    // The network goes away while the window keeps focus — a Wi-Fi drop at the
    // keyboard, not an alt-tab. One read fails and the identity stays up as
    // unconfirmed, which is correct.
    await drive(page, "t.setMode('refused'); t.clearReads(); t.focusOnly();")
    await page.waitForFunction(() => (window as any).timeline.snapshot().status === 'temporarily-unavailable')
    const refused = await snapshot(page)
    assert.equal(refused.status, 'temporarily-unavailable', 'a transport failure is never a sign-out')
    assert.equal(refused.authorized, false, 'an identity kept on screen is not permitted access')
    assert.equal(refused.user, 'user-a', 'the identity stays named')

    // Ninety seconds later the network is back. NOTHING else happens: no
    // alt-tab, no native frame, no click. The store must notice. (The clock
    // jump is what separates this from the failed read above: an outage and its
    // recovery are not the same wake, and `codevalancheWakeSignal.ts` coalesces
    // only the burst of a single resume.)
    await drive(page, "t.setMode('ok'); t.clearReads(); c.jump(90_000); t.onlineOnly();")
    await page.waitForFunction(
      () => (window as any).timeline.snapshot().status === 'authenticated',
      undefined,
      { timeout: 5_000 },
    )
    assert.ok(
      await readCount(page) >= 1,
      'the restored network must cost at least the one read that confirms the session',
    )
    const recovered = await snapshot(page)
    assert.equal(recovered.authorized, true)
    assert.equal(recovered.gen, refused.gen, 'recovering the same identity is not an identity change')
  } finally {
    await browser.close()
  }
})

test('a bare 401 on the first read after a long sleep does not sign the user out', async () => {
  const { browser, page } = await openTimeline(BUNDLE)
  try {
    // One bare 401 before the machine sleeps. The store keeps the identity and
    // schedules its own re-ask: this is the first strike.
    await drive(page, "t.setMode('401-bare'); t.clearReads(); t.focusOnly();")
    await page.waitForFunction(() => (window as any).timeline.snapshot().status === 'revalidating')
    const firstStrike = await snapshot(page)
    assert.equal(firstStrike.user, 'user-a', 'one unexplained 401 does not take the identity away')

    // Eight hours pass. Then the machine wakes, the sidecar is not up yet, and
    // its proxy answers a 401 that names nothing — which is not a statement
    // about the credential at all.
    // The wait outlasts the store's own re-ask (CODEVALANCHE_SESSION_REAUTH_RETRY_MS,
    // 1.5 s) on purpose: checking before it lands would pass while the state was
    // still `revalidating` on its way to `revoked`, which is the mutation this
    // scenario is here to notice.
    await drive(page, 'c.jump(8 * 60 * 60_000); t.clearReads(); t.wake();')
    await page.clock.runFor(3_000)
    assert.ok(await readCount(page) >= 2, 'the store must have re-asked at least once inside this window')
    const afterWake = await snapshot(page)
    assert.notEqual(
      afterWake.status,
      'revoked',
      'a 401 that names no reason is not a confirmed revocation, and two strikes eight hours apart are not consecutive',
    )
    assert.notEqual(afterWake.status, 'signed-out')
    assert.equal(afterWake.user, 'user-a', 'the identity must still be named after the wake')
    assert.equal(afterWake.authorized, false, 'and it must not be treated as permitted access')

    // A 401 the server DID explain still signs the user out, immediately. The
    // tolerance is for answers nobody stands behind, not for revocations.
    await drive(page, "t.setMode('401-revoked'); t.focusOnly();")
    await page.waitForFunction(
      () => (window as any).timeline.snapshot().status === 'revoked',
      undefined,
      { timeout: 5_000 },
    )
    assert.equal((await snapshot(page)).user, null, 'a named revocation is authoritative')
  } finally {
    await browser.close()
  }
})

test('the refusal streak does not survive a suspend, and the second strike after a wake still signs out', async () => {
  const { browser, page } = await openTimeline(BUNDLE)
  try {
    // Strike one, before the machine sleeps, from an answer the server DID
    // name. The identity stays and the store schedules its own re-ask.
    await drive(page, "t.setMode('401-revoked'); t.clearReads(); t.focusOnly();")
    await page.waitForFunction(() => (window as any).timeline.snapshot().status === 'revalidating')

    // The machine suspends before that re-ask can land, so the read it starts
    // never answers. Eight hours later the window is raised; the wake's own
    // read replaces the abandoned one, and the answer is the same named
    // refusal — which on a machine whose account service has not come back is
    // exactly what a transient failure looks like.
    await drive(page, 't.hold(true);')
    await page.clock.runFor(1_500)
    await page.waitForFunction(() => (window as any).timeline.heldCount() >= 1, undefined, { timeout: 5_000 })
    await drive(page, 'c.jump(8 * 60 * 60_000); t.hold(false); t.wake();')
    await page.waitForFunction(() => (window as any).timeline.reads().at(-1)?.settled)
    const afterWake = await snapshot(page)
    assert.equal(
      afterWake.status,
      'revalidating',
      'two refusals eight hours apart were counted as one streak, so the first read after the wake signed the user out',
    )
    assert.equal(afterWake.user, 'user-a')

    // And the re-ask that follows THIS refusal, moments later, is still
    // authoritative: the window resets the streak, it does not remove it.
    await page.clock.runFor(1_500)
    await page.waitForFunction(
      () => (window as any).timeline.snapshot().status === 'revoked',
      undefined,
      { timeout: 8_000 },
    )
    assert.equal((await snapshot(page)).user, null, 'a confirmed revocation must still end the session')
  } finally {
    await browser.close()
  }
})

test('a named unavailability on wake is never published as a revocation', async () => {
  const { browser, page } = await openTimeline(BUNDLE)
  try {
    await drive(page, "t.setMode('503-named'); t.clearReads(); c.jump(30 * 60_000); t.wake();")
    await page.waitForFunction(() => (window as any).timeline.snapshot().status === 'temporarily-unavailable')
    const state = await snapshot(page)
    assert.equal(state.errorKind, 'unavailable')
    assert.equal(state.user, 'user-a')
    // Repeat it: an unavailability must not accumulate into a sign-out however
    // many times the machine wakes into a dead account service.
    for (let i = 0; i < 4; i += 1) {
      const previous = await readCount(page)
      await drive(page, 'c.jump(60 * 60_000); t.wake();')
      await page.waitForFunction(count => {
        const timeline = (window as any).timeline
        return timeline.readCount() > count && timeline.reads().at(-1).settled && timeline.snapshot().status === 'temporarily-unavailable'
      }, previous)
    }
    const after = await snapshot(page)
    assert.equal(after.status, 'temporarily-unavailable', 'four failed wakes are still an outage, not a revocation')
    assert.equal(after.user, 'user-a')
  } finally {
    await browser.close()
  }
})

test('an account switch during recovery strips the publication authority of the work already in flight', async () => {
  const { browser, page } = await openTimeline(BUNDLE)
  try {
    // A surface starts work under account A — a permissions probe, a models
    // compute, a conversation read: whatever it is, it took a ticket.
    await drive(page, 't.beginBound();')
    assert.equal(await page.evaluate(() => (window as any).timeline.mayBoundPublish()), true)

    // The machine wakes and the session read is slow (the sidecar is busy). The
    // read is held open.
    await drive(page, "t.hold(true); t.clearReads(); c.jump(8 * 60 * 60_000); t.wake();")
    await page.waitForFunction(() => (window as any).timeline.heldCount() === 1)

    // Mid-recovery the shell publishes the sign-out that precedes a switch to
    // B. The committed generation must move NOW, not when the held read
    // settles — otherwise A's work keeps publication authority for as long as
    // the read takes, which is up to the whole read deadline.
    await drive(page, 't.announceSignOut();')
    assert.equal(
      await page.evaluate(() => (window as any).timeline.mayBoundPublish()),
      false,
      "work started under A must lose its publication authority the moment the shell says A is going away",
    )

    // B commits. A's held answer is released afterwards and must publish nothing.
    await drive(page, "t.setIdentity({ tenantId: 't-b', userId: 'user-b', email: 'b@example.com' }); t.hold(false); t.emitNative('success');")
    await page.waitForFunction(() => (window as any).timeline.snapshot().user === 'user-b')
    const releasedA = await page.evaluate(() => (window as any).timeline.releaseHeld())
    assert.equal(releasedA, 1, "A's read was held and is only now allowed to answer")
    await page.clock.runFor(300)
    const committed = await snapshot(page)
    assert.equal(committed.user, 'user-b', "A's late answer must not land in B")
    assert.equal(committed.authorized, true)
    assert.equal(await page.evaluate(() => (window as any).timeline.mayBoundPublish()), false)
  } finally {
    await browser.close()
  }
})

test('a session read the wake started is cancelled through the read\'s own controller, not a second one', async () => {
  const { browser, page } = await openTimeline(BUNDLE)
  try {
    // The wake hands every task it admits an AbortSignal, and the session store
    // chains it onto the ONE controller its fetch already uses (owner review of
    // plan P3). Two things have to be true: aborting that signal stops the
    // request, and the store does not build a second controller for the same
    // read — a request with two owners is a request nobody can be sure is still
    // wanted.
    await drive(page, "t.hold(true); t.clearReads(); c.jump(8 * 60 * 60_000); t.wake();")
    await page.waitForFunction(() => (window as any).timeline.heldCount() === 1)
    assert.equal(
      await page.evaluate(() => (window as any).timeline.reads().filter((r: { aborted: boolean }) => r.aborted).length),
      0,
      'the read is in flight and nobody has cancelled it yet',
    )

    // Cancel the slot the way the deadline does.
    await drive(page, 't.abortWakeSlots();')
    await page.waitForFunction(
      () => (window as any).timeline.reads().every((r: { aborted: boolean }) => r.aborted),
      undefined,
      { timeout: 5_000 },
    )
    assert.equal(
      await page.evaluate(() => (window as any).timeline.controllersPerRead()),
      1,
      'the read must be owned by exactly one controller: the store chains the wake signal, it does not add a second',
    )

    // And the identity survives a cancelled read: an abort is not an answer
    // about the account, so it is an unavailability at worst, never a sign-out.
    await drive(page, 't.hold(false); t.releaseHeld();')
    await page.clock.runFor(300)
    const afterAbort = await snapshot(page)
    assert.equal(afterAbort.user, 'user-a', 'a cancelled read took the identity off screen')
    assert.notEqual(afterAbort.status, 'revoked')
    assert.notEqual(afterAbort.status, 'signed-out')
  } finally {
    await browser.close()
  }
})

test('a wake that also carries a native account frame does not multiply the read per trigger', async () => {
  const { browser, page } = await openTimeline(BUNDLE)
  try {
    // A resume often re-publishes the native account state as well. That frame
    // is a real "the identity may have changed" signal and is allowed its own
    // read; what must not happen is one read per EVENT.
    await clearReads(page)
    await drive(page, "c.jump(30 * 60_000); t.wake(); t.emitNative('success');")
    await page.clock.runFor(500)
    const reads = await readCount(page)
    assert.ok(reads <= 2, `a wake plus one native frame must cost at most two reads, measured ${reads}`)
    const aborted = await page.evaluate(() => (window as any).timeline.reads().filter((r: { aborted: boolean }) => r.aborted).length)
    assert.ok(aborted <= 1, 'at most one read may be abandoned by the one that replaces it')
    assert.equal((await snapshot(page)).status, 'authenticated')
  } finally {
    await browser.close()
  }
})
