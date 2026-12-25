import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import type { Page } from "playwright"
import { createWelcomeFixture, startWelcome } from "../_helpers/codevalancheWelcomeFixture.mts"

const capabilities = { accounts: "configured", signup: true, google: true, localFallback: true }

const mount = createWelcomeFixture(`
    const options = globalThis.__guestFixture, values = new Map(), errors = [];
    let listener = () => {}, resolveInitial;
    const initial = options.pending ? new Promise(resolve => { resolveInitial = resolve; }) : Promise.resolve({ ok: true, state: options.state });
    const harness = globalThis.__guestHarness = { subscribed: false, settled: false, reloadTimers: 0, webGuestRequests: 0, refuseNextSkip: false, errors,
      emit: state => listener(state), resolveInitial: state => resolveInitial({ ok: true, state }) };
    window.addEventListener("error", event => errors.push(event.message));
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: key => { if (options.storageThrows) throw new Error("storage disabled"); return values.get(key) ?? null; },
      setItem: (key, value) => { if (options.storageThrows) throw new Error("storage disabled"); values.set(key, value); }, removeItem: key => values.delete(key)
    } });
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (String(callback).includes("location.reload")) { harness.reloadTimers++; return 1; }
      return schedule(callback, delay, ...args);
    };
    window.fetch = async url => { if (String(url).includes("dev-signin")) harness.webGuestRequests++; return { ok: true, json: async () => ({ enabledBrokers: [], signup: false, localFallback: false }) }; };
    window.codevalancheDesktop = { accountAuth: {
      getState: () => initial.then(value => { schedule(() => { harness.settled = true; }, 30); return value; }),
      onState: next => { listener = next; harness.subscribed = true; return () => { listener = () => {}; }; },
      start: async mode => { harness.starts = [...(harness.starts ?? []), mode]; return { ok: true, state: { phase: "waiting_browser", mode } }; },
      cancel: async () => ({ ok: true, state: { phase: "idle" } }),
      skip: async () => {
        if (harness.refuseNextSkip) { harness.refuseNextSkip = false; return { ok: false, error: "account_auth_skip_unavailable" }; }
        const state = { phase: "success", mode: "skip", capabilities: options.state.capabilities }; listener(state); return { ok: true, state };
      }
    } };
    require("react-dom/client").createRoot(document.getElementById("root")).render(require("react").createElement(require("@/app/_components/LoginModal").LoginModal, { overSession: options.overSession }));
`, {
  "@/lib/codevalanche/session/useCodevalancheSession.ts": "exports.useCodevalancheSession = () => ({ session: { tenantId: 'local-dev', userId: 'local-user', source: 'local-dev', provider: 'codevalanche-desktop', groups: [] }, isLoading: false, status: 'authenticated' });",
  "@/lib/localization/codevalancheStudioLocalization.ts": "exports.useCodevalancheStudioLocalization = () => ({ t: (key) => key });",
  "@/app/_components/Spinner": "exports.Spinner = () => null;",
})

async function fixture(t: test.TestContext, state: unknown, pending = false, storageThrows = false, overSession = false): Promise<Page> {
  const { page } = await mount(t, page => page.evaluate(options => {
    globalThis.__guestFixture = options
  }, { state, pending, storageThrows, overSession }))
  // The pending snapshot cases emit immediately. Wait for the real listener.
  await page.waitForFunction(() => globalThis.__guestHarness?.subscribed)
  return page
}

test("native Guest boot hides first-launch onboarding with empty origin storage and schedules no reload", async (t) => {
  const page = await fixture(t, { phase: "idle", mode: "skip", capabilities })
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  assert.equal(await page.getByRole("dialog").count(), 0, "a native profile Guest choice must outlive renderer storage")
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.reloadTimers), 0)
  assert.deepEqual(await page.evaluate(() => globalThis.__guestHarness.errors), [])
})

test("native logout Welcome requires a new explicit Guest choice", async (t) => {
  const page = await fixture(t, { phase: "idle", mode: null, capabilities }, false, true)
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  assert.equal(await page.getByRole("dialog").count(), 1)
  assert.equal(await page.getByTestId("welcome-log-in").isEnabled(), true)
  assert.equal(await page.getByTestId("welcome-skip-for-now").isEnabled(), true)
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.reloadTimers), 0)
  assert.deepEqual(await page.evaluate(() => globalThis.__guestHarness.errors), [])
})

test("native Guest entry also works when renderer storage is unavailable", async (t) => {
  const page = await fixture(t, { phase: "idle", mode: "skip", capabilities }, false, true)
  await page.waitForFunction(() => globalThis.__guestHarness.settled || globalThis.__guestHarness.errors.length > 0)
  assert.deepEqual(await page.evaluate(() => globalThis.__guestHarness.errors), [], "native entry must not read browser storage")
  assert.equal(await page.getByRole("dialog").count(), 0)
})

test("a delayed getState snapshot cannot undo a newer sign-in subscription frame", async (t) => {
  const page = await fixture(t, { phase: "idle", capabilities }, true)
  await page.evaluate((capabilities) => globalThis.__guestHarness.emit({ phase: "waiting_browser", mode: "signin", capabilities }), capabilities)
  await startWelcome(page)
  await page.waitForSelector('[data-testid="welcome-cancel-sign-in"]')
  await page.evaluate((capabilities) => globalThis.__guestHarness.resolveInitial({ phase: "idle", capabilities }), capabilities)
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  assert.equal(await page.getByTestId("welcome-cancel-sign-in").count(), 1)
})

test("an already completed Guest snapshot does not reload each newly mounted document", async (t) => {
  const page = await fixture(t, { phase: "success", mode: "skip", capabilities })
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  assert.equal(await page.getByRole("dialog").count(), 0)
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.reloadTimers), 0, "getState is a snapshot, not a new Guest transition")
})

test("Guest remains usable during offline restore and a delayed initial state cannot replace the Guest transition", async (t) => {
  const page = await fixture(t, { phase: "idle", capabilities }, true)
  await page.evaluate((capabilities) => globalThis.__guestHarness.emit({ phase: "restoring", mode: "restore", capabilities }), capabilities)
  await startWelcome(page)
  await page.waitForSelector('[data-testid="welcome-skip-for-now"]')
  assert.equal(await page.getByTestId("welcome-skip-for-now").isEnabled(), true, "Guest must not wait for the provider")
  await page.getByTestId("welcome-skip-for-now").click()
  await page.waitForFunction(() => globalThis.__guestHarness.reloadTimers > 0)
  await page.evaluate(() => globalThis.__guestHarness.resolveInitial({ phase: "error", mode: "restore", errorCode: "idp_unavailable" }))
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  assert.equal(await page.getByRole("dialog").count(), 0)
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.reloadTimers), 1, "the transition reloads once")
  assert.deepEqual(await page.evaluate(() => globalThis.__guestHarness.errors), [])
})

test("misconfigured native accounts still expose a working local Guest path", async (t) => {
  const page = await fixture(t, { phase: "error", errorCode: "idp_misconfigured", capabilities: { ...capabilities, accounts: "misconfigured" } })
  await startWelcome(page)
  await page.waitForSelector('[data-testid="welcome-skip-for-now"]')
  assert.equal(await page.getByTestId("welcome-skip-for-now").isEnabled(), true)
  await page.getByTestId("welcome-skip-for-now").click()
  await page.waitForFunction(() => globalThis.__guestHarness.reloadTimers > 0)
  assert.equal(await page.getByRole("dialog").count(), 0)
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.webGuestRequests), 0)
})

test("a refused native Guest attempt leaves the button available for retry", async (t) => {
  const page = await fixture(t, { phase: "idle", capabilities })
  await startWelcome(page)
  await page.waitForSelector('[data-testid="welcome-skip-for-now"]')
  await page.evaluate(() => globalThis.__guestHarness.refuseNextSkip = true)
  await page.getByTestId("welcome-skip-for-now").click()
  await page.waitForSelector('[role="alert"]')
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.reloadTimers), 0)
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.webGuestRequests), 0)
  assert.equal(await page.evaluate(() => localStorage.getItem("codevalanche-account-choice")), null)
  assert.equal(await page.getByTestId("welcome-skip-for-now").isEnabled(), true)
  await page.getByTestId("welcome-skip-for-now").click()
  await page.waitForFunction(() => globalThis.__guestHarness.reloadTimers === 1)
  assert.equal(await page.getByRole("dialog").count(), 0)
})

// #119 (owner, 11 Oct 2026): Guest stays enabled during a sign-in, as in the
// Codex CLI picker; the shell cancels that sign-in and keeps Guest next boot.
test("Guest stays available during an in-flight sign-in and wins", async (t) => {
  const page = await fixture(t, { phase: "idle", capabilities })
  await startWelcome(page)
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  await page.evaluate((capabilities) => globalThis.__guestHarness.emit({ phase: "waiting_browser", mode: "signin", capabilities }), capabilities)
  await page.waitForSelector('[data-testid="welcome-cancel-sign-in"]')
  assert.equal(await page.getByTestId("welcome-skip-for-now").isEnabled(), true, "Guest was disabled during a sign-in")
  await page.getByTestId("welcome-skip-for-now").click()
  await page.waitForFunction(() => globalThis.__guestHarness.reloadTimers > 0)
  assert.equal(await page.getByRole("dialog").count(), 0)
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.reloadTimers), 1)
})

// Maintainer, 22 Dec 2026: no extra clicks. A browser closed too early used to ask
// for Cancel first, and only then for another try.
test("a browser closed too early takes one click to open again", async (t) => {
  const page = await fixture(t, { phase: "idle", capabilities })
  await startWelcome(page)
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  await page.getByTestId("welcome-log-in").click()
  await page.waitForSelector('[data-testid="welcome-cancel-sign-in"]')
  await page.getByTestId("welcome-log-in").click()
  await page.waitForFunction(() => globalThis.__guestHarness.starts.length === 2)
  assert.deepEqual(await page.evaluate(() => globalThis.__guestHarness.starts), ["signin", "signin"])
  await page.evaluate((capabilities) => globalThis.__guestHarness.emit({ phase: "exchanging", mode: "signin", capabilities }), capabilities)
  await page.waitForFunction(() => (document.querySelector('[data-testid="welcome-log-in"]') as HTMLButtonElement).disabled)
})

test("a Cancel answered with idle ends the sign-in wait at once", async (t) => {
  const page = await fixture(t, { phase: "idle", capabilities })
  await startWelcome(page)
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  await page.evaluate((capabilities) => globalThis.__guestHarness.emit({ phase: "waiting_browser", mode: "signin", capabilities }), capabilities)
  await page.getByTestId("welcome-cancel-sign-in").click()
  await page.waitForSelector('[data-testid="welcome-cancel-sign-in"]', { state: "detached" })
  assert.equal(await page.getByTestId("welcome-log-in").isEnabled(), true)
  assert.equal(await page.evaluate(() => globalThis.__guestHarness.reloadTimers), 0)
})

// B2 (owner, 11 Oct 2026): the packaged shell re-mints the local Guest session
// at Sign out, so the Studio chrome offers the Welcome over that session too.
test("Studio chrome offers the Welcome over a session that is not an account", async () => {
  const chrome = await fs.readFile(path.join(process.cwd(), "app/studio/_components/StudioLayoutChrome.tsx"), "utf8")
  const studio = chrome.slice(chrome.indexOf('data-studio-viewport="true"'))
  assert.match(studio, /!isCodevalancheRealAccountSession\(session\) && !restoreUnavailableDismissed \? \([\s\S]{0,120}<LoginModal overSession \/>/)
  assert.match(chrome, /if \(!session\) \{[\s\S]{0,400}<LoginModal \/>/, "the signed-out branch keeps its Welcome")
})

test("over a Guest session, Sign out's Welcome asks again", async (t) => {
  const page = await fixture(t, { phase: "idle", mode: null, capabilities }, false, false, true)
  await startWelcome(page)
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  assert.equal(await page.getByRole("dialog").count(), 1)
  assert.equal(await page.getByTestId("welcome-skip-for-now").isEnabled(), true)
})

test("over a Guest session, a chosen Guest never sees the Welcome on boot", async (t) => {
  for (const state of [{ phase: "idle", mode: "skip", capabilities }, { phase: "success", mode: "skip", capabilities }]) {
    const page = await fixture(t, state, false, false, true)
    await page.waitForFunction(() => globalThis.__guestHarness.settled)
    assert.equal(await page.getByRole("dialog").count(), 0, `${state.phase} Guest saw the Welcome`)
    assert.equal(await page.evaluate(() => globalThis.__guestHarness.reloadTimers), 0)
  }
})

test("over a Guest session, restore frames stay with the boot surfaces", async (t) => {
  const page = await fixture(t, { phase: "restoring", mode: "restore", capabilities }, false, false, true)
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  assert.equal(await page.getByRole("dialog").count(), 0, "a restore in flight opened the Welcome")
  await page.evaluate((capabilities) => globalThis.__guestHarness.emit({ phase: "error", mode: "restore", errorCode: "exchange_invalid", capabilities }), capabilities)
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)))
  assert.equal(await page.getByRole("dialog").count(), 0, "a failed restore replaced the restore notice with the Welcome")
})

test("over a Guest session without native accounts there is nothing to sign in to", async (t) => {
  const page = await fixture(t, { phase: "idle", mode: null, capabilities: { ...capabilities, accounts: "disabled" } }, false, false, true)
  await page.waitForFunction(() => globalThis.__guestHarness.settled)
  assert.equal(await page.getByRole("dialog").count(), 0)
})

declare global {
  var __guestFixture: { state: unknown; pending: boolean; storageThrows: boolean; overSession: boolean }
  var __guestHarness: {
    subscribed: boolean; settled: boolean; reloadTimers: number; webGuestRequests: number; refuseNextSkip: boolean; errors: string[]
    emit(state: unknown): void; resolveInitial(state: unknown): void
  }
}
