import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import type { Page } from "playwright"
import { createWelcomeFixture, startWelcome } from "../_helpers/codevalancheWelcomeFixture.mts"

const ROUND_TWO_SCREENSHOTS = process.env.CODEVALANCHE_WELCOME_SCREENSHOTS || path.join(process.cwd(), "scratchpad/task9-fix-round-2/screenshots")

async function prepareStorage(page: Page) {
  await page.evaluate(() => {
    const values = new Map<string, string>()
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, String(value)),
        removeItem: (key: string) => values.delete(key),
      },
    })
  })
}

const mount = createWelcomeFixture(`
    const React = require("react");
    const { createRoot } = require("react-dom/client");
    const { LoginModal } = require("@/app/_components/LoginModal");
    const { __setLocale } = require("@/lib/localization/codevalancheStudioLocalization.ts");
    let webGuestRequests = 0;
    window.fetch = async url => {
      if (String(url).includes("dev-signin")) webGuestRequests++;
      if (!String(url).includes("/auth/web/capabilities")) throw new Error("offline account fixture");
      return { ok: true, json: async () => ({ enabledBrokers: [], localFallback: false }) };
    };
    let startResult = { ok: false, error: "timeout" };
    let skipCalls = 0;
    let stateListener = () => {};
    const bridge = {
      start: async () => startResult,
      cancel: async () => ({ ok: true, state: { phase: "idle" } }),
      skip: async () => {
        skipCalls += 1;
        return { ok: true, state: { phase: "success", mode: "skip", capabilities: { accounts: "disabled", signup: false, google: false, localFallback: true } } };
      },
      getState: async () => ({
        ok: true,
        state: {
          phase: "idle",
          capabilities: { accounts: "configured", signup: true, google: true, localFallback: true },
        },
      }),
      onState: (listener) => { stateListener = listener; return () => { stateListener = () => {}; }; },
    };
    window.codevalancheDesktop = { accountAuth: bridge };

    function App() {
      return React.createElement("div", { "data-mount": "one" }, React.createElement(LoginModal));
    }
    createRoot(document.getElementById("root")).render(React.createElement(App));

    globalThis.__loginLocaleHarness = {
      async setLocale(locale) { require("react-dom").flushSync(() => __setLocale(locale)); },
      async failWithTimeout() {
        startResult = { ok: false, error: "timeout" };
        document.querySelector('[data-testid="welcome-continue-google"]').click();
      },
      async startWithPhaseError(errorCode) {
        startResult = { ok: true, state: { phase: "error", errorCode } };
        document.querySelector('[data-testid="welcome-continue-google"]').click();
      },
      async emitPhaseError(errorCode) {
        stateListener({ phase: "error", errorCode });
      },
      webGuestRequests: () => webGuestRequests,
      async guestOnly() {
        stateListener({ phase: "idle", capabilities: { accounts: "disabled", signup: false, google: false, localFallback: true } });
      },
      async skipGuestOnly() {
        document.querySelector('[data-testid="welcome-skip-for-now"]').click();
      },
      readGuestOnly() {
        return {
          skipCalls,
          choice: window.localStorage.getItem("codevalanche-account-choice"),
          alert: document.querySelector('[role="alert"]')?.textContent || "",
        };
      },
      read() {
        const google = document.querySelector('[data-testid="welcome-continue-google"]');
        const guest = document.querySelector('[data-testid="welcome-skip-for-now"]');
        return {
          mount: document.querySelector("[data-mount]").dataset.mount,
          title: document.querySelector("#codevalanche-welcome-title").textContent,
          google: google?.textContent.trim() || "",
          googleName: google?.getAttribute("aria-label") || null,
          guest: guest.textContent.trim(),
          alert: document.querySelector('[role="alert"]')?.textContent || "",
          focused: document.activeElement?.getAttribute("data-testid") || "",
        };
      },
    };
`, {
    "@/lib/codevalanche/session/useCodevalancheSession.ts": "exports.useCodevalancheSession = () => ({ session: null, isLoading: false });",
    "@/lib/codevalanche/session/codevalancheAccountSession": "exports.isCodevalancheRealAccountSession = () => false;",
    "@/app/_components/Spinner": `
      const React = require("react");
      exports.Spinner = () => React.createElement("span", { "aria-hidden": "true" }, "…");
    `,
    "@/lib/localization/codevalancheStudioLocalization.ts": `
      const React = require("react");
      let locale = "en";
      const listeners = new Set();
      const COPY = {
        en: {
          "studio.account.welcomeTitle": "Welcome to Codevalanche",
          "studio.account.welcomeSubtitle": "Unlock all features by logging in",
          "studio.account.continueWithProvider": "Continue with {provider}",
          "studio.account.logInWithProvider": "Log in with {provider}",
          "studio.account.continueAsGuest": "Continue as Guest",
          "studio.account.error.timeout": "Sign-in timed out. Please try again.",
          "studio.account.error.rateLimited": "Too many attempts. Wait a moment and try again.",
          "studio.account.error.rejected": "Sign-in was not accepted. Please try again.",
        },
        ro: {
          "studio.account.welcomeTitle": "Bun venit la Codevalanche",
          "studio.account.welcomeSubtitle": "Deblochează toate funcțiile prin autentificare",
          "studio.account.continueWithProvider": "Continuă cu {provider}",
          "studio.account.logInWithProvider": "Autentifică-te cu {provider}",
          "studio.account.continueAsGuest": "Continuă ca invitat",
          "studio.account.error.timeout": "Autentificarea a expirat. Încercați din nou.",
          "studio.account.error.rateLimited": "Prea multe încercări. Așteptați puțin și încercați din nou.",
          "studio.account.error.rejected": "Autentificarea nu a fost acceptată. Încercați din nou.",
        },
      };
      const t = (key, values) => {
        let text = COPY[locale][key] || key;
        for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
        return text;
      };
      exports.useCodevalancheStudioLocalization = () => {
        React.useSyncExternalStore(
          (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
          () => locale,
          () => "en",
        );
        return { translator: { locale, t }, t };
      };
      exports.__setLocale = (next) => { locale = next; for (const listener of listeners) listener(); };
    `,
})

test("mounted login dialog localizes its controls and deferred timeout alert without remounting", async (t) => {
  const { page, pageErrors } = await mount(t, prepareStorage)
  await startWelcome(page)
  await page.waitForSelector('[role="dialog"]')
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "welcome-continue-google")
  assert.deepEqual(pageErrors, [], "the mounted fixture must load before locale behavior is asserted")

  assert.deepEqual(await page.evaluate(() => globalThis.__loginLocaleHarness.read()), {
    mount: "one",
    title: "Welcome to Codevalanche",
    google: "Continue with Google",
    googleName: "Log in with Google",
    guest: "Continue as Guest",
    alert: "",
    focused: "welcome-continue-google",
  })

  await page.evaluate(() => globalThis.__loginLocaleHarness.setLocale("ro"))
  assert.deepEqual(await page.evaluate(() => globalThis.__loginLocaleHarness.read()), {
    mount: "one",
    title: "Bun venit la Codevalanche",
    google: "Continuă cu Google",
    googleName: "Autentifică-te cu Google",
    guest: "Continuă ca invitat",
    alert: "",
    focused: "welcome-continue-google",
  })

  await page.evaluate(() => globalThis.__loginLocaleHarness.failWithTimeout())
  await page.waitForFunction(text => document.querySelector('[role="alert"]')?.textContent?.includes(text), "expirat")
  assert.equal(
    (await page.evaluate(() => globalThis.__loginLocaleHarness.read())).alert,
    "Autentificarea a expirat. Încercați din nou.",
  )

  await page.evaluate(() => globalThis.__loginLocaleHarness.startWithPhaseError("rate_limited"))
  await page.waitForFunction(text => document.querySelector('[role="alert"]')?.textContent?.includes(text), "Prea multe")
  assert.equal(
    (await page.evaluate(() => globalThis.__loginLocaleHarness.read())).alert,
    "Prea multe încercări. Așteptați puțin și încercați din nou.",
    "{ok:true,state.phase:error} returned by start must render its errorCode",
  )

  await page.evaluate(() => globalThis.__loginLocaleHarness.emitPhaseError("exchange_rejected"))
  await page.waitForFunction(text => document.querySelector('[role="alert"]')?.textContent?.includes(text), "nu a fost acceptată")
  assert.equal(
    (await page.evaluate(() => globalThis.__loginLocaleHarness.read())).alert,
    "Autentificarea nu a fost acceptată. Încercați din nou.",
    "a phase:error subscription event must not be treated as ordinary state",
  )
})

test("packaged guest-only shell keeps Continue as Guest working without web fallback", async (t) => {
  const { page, pageErrors } = await mount(t, prepareStorage)
  await startWelcome(page)
  await page.waitForSelector('[role="dialog"]')
  await page.evaluate(() => globalThis.__loginLocaleHarness.guestOnly())
  await page.waitForFunction(() => document.querySelector('[data-testid="welcome-continue-google"]') === null)
  assert.equal(await page.getByTestId("welcome-skip-for-now").count(), 1)
  await fs.mkdir(ROUND_TWO_SCREENSHOTS, { recursive: true })
  await page.screenshot({ path: path.join(ROUND_TWO_SCREENSHOTS, "guest-only-modal.png"), fullPage: true })
  await page.evaluate(() => globalThis.__loginLocaleHarness.skipGuestOnly())
  await page.waitForFunction(() => window.localStorage.getItem("codevalanche-account-choice") === "guest")
  assert.deepEqual(await page.evaluate(() => globalThis.__loginLocaleHarness.readGuestOnly()), {
    skipCalls: 1,
    choice: "guest",
    alert: "",
  })
  assert.equal(await page.evaluate(() => globalThis.__loginLocaleHarness.webGuestRequests()), 0)
  assert.deepEqual(pageErrors, [])
})

declare global {
  var __loginLocaleHarness: {
    setLocale(locale: "en" | "ro"): Promise<void>
    failWithTimeout(): Promise<void>
    startWithPhaseError(errorCode: string): Promise<void>
    emitPhaseError(errorCode: string): Promise<void>
    webGuestRequests(): number
    guestOnly(): Promise<void>
    skipGuestOnly(): Promise<void>
    readGuestOnly(): { skipCalls: number; choice: string | null; alert: string }
    read(): {
      mount: string
      title: string
      google: string
      googleName: string | null
      guest: string
      alert: string
      focused: string
    }
  }
}
