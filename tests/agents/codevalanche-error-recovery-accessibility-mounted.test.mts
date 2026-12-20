import { buildCodevalancheSecretShapeBrowserModules } from "../_helpers/codevalancheSecretShapeBrowserModules.mts"
import {CODEVALANCHE_STUDIO_MESSAGES_EN} from "../../lib/localization/bundles/enStudio.ts"
import {CODEVALANCHE_STUDIO_MESSAGES_RO} from "../../lib/localization/bundles/roStudio.ts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"

import { codevalancheNativeButtonModuleMap } from "../_helpers/codevalancheNativeButtonModuleMap.mts"

const runtimeRequire = createRequire(import.meta.url)
const STUDIO_ERROR_PATH = path.join(process.cwd(), "app/studio/error.tsx")
const GLOBAL_ERROR_PATH = path.join(process.cwd(), "app/global-error.tsx")

test("mounted Studio recovery announces the error, focuses its heading, and localizes copied status live", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<button id="before">Before</button><div id="root"></div>')
  await page.focus("#before")
  await page.evaluate(() => {
    globalThis.__copiedDiagnostics = ""
    Object.defineProperty(Navigator.prototype, "clipboard", {
      configurable: true,
      get: () => ({ writeText: async (value: string) => { globalThis.__copiedDiagnostics = value } }),
    })
  })
  await page.addScriptTag({ content: await buildBrowserBundle("studio") })
  await page.waitForSelector('[role="alert"]')
  await page.waitForFunction(() => document.activeElement?.id === "codevalanche-studio-recovery-title")
  assert.deepEqual(pageErrors, [])
  assert.deepEqual(await page.evaluate(() => globalThis.__recordedErrors), [{ code: "SCREEN_CRASHED", step: "load_screen" }],
    "the crash is recorded once for opt-in error reports")

  assert.deepEqual(await page.evaluate(() => globalThis.__recoveryHarness.read()), {
    mount: "one",
    title: "Studio hit a recoverable error.",
    retry: "Try again",
    secondary: "Copy diagnostics",
    status: "",
    focused: "codevalanche-studio-recovery-title",
    lang: "",
    dir: "",
  })
  await page.evaluate(() => globalThis.__recoveryHarness.setLocale("ro"))
  assert.deepEqual(await page.evaluate(() => globalThis.__recoveryHarness.read()), {
    mount: "one",
    title: "Studio a întâmpinat o eroare recuperabilă.",
    retry: "Încearcă din nou",
    secondary: "Copiază diagnosticul",
    status: "",
    focused: "codevalanche-studio-recovery-title",
    lang: "",
    dir: "",
  })
  await page.evaluate(() => globalThis.__recoveryHarness.clickSecondary())
  const copied = await page.evaluate(() => ({
    diagnostics: globalThis.__copiedDiagnostics,
    recovery: globalThis.__recoveryHarness.read(),
  }))
  assert.match(copied.diagnostics, /digest: studio-digest/)
  assert.equal(copied.recovery.secondary, "Copiat")
  assert.equal(copied.recovery.status, "Copiat")
})

test("mounted global recovery keeps diagnostic identity while localizing document language and focus", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message))
  await page.setContent('<button id="before">Before</button>')
  await page.focus("#before")
  await page.addScriptTag({ content: await buildBrowserBundle("global") })
  await page.waitForSelector('[role="alert"]')
  await page.waitForFunction(() => document.activeElement?.id === "codevalanche-global-recovery-title")
  assert.deepEqual(pageErrors, [])

  assert.deepEqual(await page.evaluate(() => globalThis.__recoveryHarness.read()), {
    mount: "one",
    title: "Codevalanche could not render this screen.",
    retry: "Try again",
    secondary: "Diagnose",
    status: "",
    focused: "codevalanche-global-recovery-title",
    lang: "en",
    dir: "ltr",
  })
  // The marker is the code itself, never glued English ("Digest …") in another language.
  assert.doesNotMatch(await page.locator('[role="alert"]').innerText(), /global-digest|CV-/u)
  assert.equal(await page.locator('[role="alert"]').getAttribute("data-slot"),"card")
  assert.equal(await page.locator('[role="alert"]').getAttribute("data-diagnostic-marker"),"global-digest")
  assert.equal(await page.getByRole("link",{name:"Diagnose",exact:true}).getAttribute("href"),"/studio")

  await page.evaluate(() => globalThis.__recoveryHarness.setLocale("ro"))
  assert.deepEqual(await page.evaluate(() => globalThis.__recoveryHarness.read()), {
    mount: "one",
    title: "Codevalanche nu a putut afișa acest ecran.",
    retry: "Încearcă din nou",
    secondary: "Diagnosticare",
    status: "",
    focused: "codevalanche-global-recovery-title",
    lang: "ro",
    dir: "ltr",
  })
  assert.doesNotMatch(await page.locator('[role="alert"]').innerText(), /global-digest|CV-/u)
  await page.getByRole("button",{name:"Încearcă din nou",exact:true}).click()
  assert.equal(await page.evaluate(()=>globalThis.__resetCount),1)
  assert.doesNotMatch(await page.locator('[role="alert"]').textContent() ?? "", /Digest/)
})

async function buildBrowserBundle(mode: "studio" | "global"): Promise<string> {
  const readRuntime = async (packageName: string, fileName: string) => {
    const root = path.dirname(runtimeRequire.resolve(`${packageName}/package.json`))
    return fs.readFile(path.join(root, "cjs", fileName), "utf8")
  }
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler, studioError, globalError] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
    compile(STUDIO_ERROR_PATH),
    compile(GLOBAL_ERROR_PATH),
  ])
  const localeState = `
    const React = require("react");
    let locale = "en";
    const listeners = new Set();
    const COPY = {
      en: {
        "common.tryAgain": "Try again",
        "studio.core.tryAgain": "Try again",
        "studio.recovery.studio.eyebrow": "Studio recovery",
        "studio.recovery.studio.title": "Studio hit a recoverable error.",
        "studio.recovery.studio.description": "Your project files were not changed by this screen. Try again, or copy the short diagnostic marker if the failure repeats.",
        "studio.recovery.copyDiagnostics": "Copy diagnostics",
        "studio.recovery.copied": "Copied",
        "studio.recovery.global.eyebrow": "Codevalanche recovery",
        "studio.recovery.global.title": "Codevalanche could not render this screen.",
        "studio.recovery.global.description": ${JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_EN["studio.recovery.global.description"])},
        "studio.recovery.diagnose": "Diagnose",
      },
      ro: {
        "common.tryAgain": "Încearcă din nou",
        "studio.core.tryAgain": "Încearcă din nou",
        "studio.recovery.studio.eyebrow": "Recuperare Studio",
        "studio.recovery.studio.title": "Studio a întâmpinat o eroare recuperabilă.",
        "studio.recovery.studio.description": "Fișierele proiectului nu au fost modificate de acest ecran. Încearcă din nou sau copiază marcajul scurt de diagnostic dacă problema se repetă.",
        "studio.recovery.copyDiagnostics": "Copiază diagnosticul",
        "studio.recovery.copied": "Copiat",
        "studio.recovery.global.eyebrow": "Recuperare Codevalanche",
        "studio.recovery.global.title": "Codevalanche nu a putut afișa acest ecran.",
        "studio.recovery.global.description": ${JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_RO["studio.recovery.global.description"])},
        "studio.recovery.diagnose": "Diagnosticare",
      },
    };
    const t = (key, values) => {
      let text = COPY[locale][key] || key;
      for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
      return text;
    };
    const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
    const snapshot = () => locale;
    exports.useStudio = () => {
      React.useSyncExternalStore(subscribe, snapshot, () => "en");
      return { translator: { locale, t }, t };
    };
    exports.useRuntime = () => {
      React.useSyncExternalStore(subscribe, snapshot, () => "en");
      return { translator: { locale, t }, resolution: { direction: "ltr" } };
    };
    exports.__setLocale = (next) => { locale = next; for (const listener of listeners) listener(); };
  `
  const modules: Record<string, string> = {
    ...await codevalancheNativeButtonModuleMap(),
    "@/components/ui/card": await compile(path.join(process.cwd(),"components/ui/card.tsx")),
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    "studio-error": studioError,
    "global-error": globalError,
    "locale-state": localeState,
    "@/lib/localization/codevalancheStudioLocalization.ts": `
      const state = require("locale-state");
      exports.useCodevalancheStudioLocalization = state.useStudio;
    `,
    "@/lib/localization/codevalancheLocalizationRuntime.ts": `
      const state = require("locale-state");
      exports.useCodevalancheLocalization = state.useRuntime;
    `,
    "@/lib/desktop/diagnostics/index.ts":
      "exports.redactCodevalancheDiagnosticText = (text) => ({ text });",
    // 8 Nov 2026 (835a93455, 2ba4a21d7): both recovery screens format their
    // sentences through the real failure formatter, and the Studio one records
    // the crash for opt-in error reports. The formatter and its redaction are
    // compiled for real; the report recorder (storage and network) is a stub
    // that only counts calls.
    "@/lib/agent/codevalancheUserFacingFailure": await compile(path.join(process.cwd(), "lib/agent/codevalancheUserFacingFailure.ts")),
    ...await buildCodevalancheSecretShapeBrowserModules(),
    "./codevalancheSecretLikeRedaction.ts": await compile(path.join(process.cwd(), "lib/agent/codevalancheSecretLikeRedaction.ts")),
    "@/lib/codevalanche/errorReports/codevalancheErrorReports.ts":
      "exports.recordCodevalancheError = (report) => { (globalThis.__recordedErrors ||= []).push(report); };",
    entry: compileEntry(mode),
  }
  const factories = Object.entries(modules).map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      const factories = { ${factories} };
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function require(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected recovery dependency: " + id);
        if (cache[id]) return cache[id].exports;
        const module = { exports: {} };
        cache[id] = module;
        factories[id](module, module.exports, require, process);
        return module.exports;
      }
      require("entry");
    })();
  `
}

async function compile(file: string): Promise<string> {
  return ts.transpileModule(await fs.readFile(file, "utf8"), {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: file,
  }).outputText
}

function compileEntry(mode: "studio" | "global"): string {
  const componentImport = mode === "studio"
    ? 'import Recovery from "studio-error";'
    : 'import Recovery from "global-error";'
  const error = mode === "studio"
    ? 'Object.assign(new Error("Studio failed"), { digest: "studio-digest" })'
    : 'Object.assign(new Error("Global failed"), { digest: "global-digest" })'
  const root = mode === "studio"
    ? 'createRoot(document.getElementById("root")).render(React.createElement("div", { "data-mount": "one" }, React.createElement(Recovery, { error, reset: () => { globalThis.__resetCount += 1; } })));'
    : 'createRoot(document).render(React.createElement(Recovery, { error, reset: () => { globalThis.__resetCount += 1; } }));'
  return ts.transpileModule(`
    import React from "react";
    import { createRoot } from "react-dom/client";
    ${componentImport}
    import { __setLocale } from "locale-state";
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const error = ${error};
    globalThis.__resetCount = 0;
    ${root}
    globalThis.__recoveryHarness = {
      async setLocale(locale) { __setLocale(locale); await flush(); await flush(); },
      async clickSecondary() {
        const controls = [...document.querySelectorAll('[role="alert"] button, [role="alert"] a')];
        controls[1].click();
        await flush(); await flush();
      },
      read() {
        const controls = [...document.querySelectorAll('[role="alert"] button, [role="alert"] a')];
        return {
          mount: document.querySelector("[data-mount]")?.dataset.mount || "one",
          title: document.querySelector("h1").textContent,
          retry: controls[0]?.textContent || "",
          secondary: controls[1]?.textContent || "",
          status: document.querySelector('[role="status"]')?.textContent || "",
          focused: document.activeElement?.id || "",
          lang: document.documentElement.getAttribute("lang") || "",
          dir: document.documentElement.getAttribute("dir") || "",
        };
      },
    };
  `, {
    compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: `${mode}-recovery-entry.ts`,
  }).outputText
}

declare global {
  var __copiedDiagnostics: string
  var __resetCount: number
  var __recoveryHarness: {
    setLocale(locale: "en" | "ro"): Promise<void>
    clickSecondary(): Promise<void>
    read(): {
      mount: string
      title: string
      retry: string
      secondary: string
      status: string
      focused: string
      lang: string
      dir: string
    }
  }
}

test("all seventeen global recovery descriptions keep advice without visible diagnostic markers",async()=>{const files=(await fs.readdir("lib/localization/bundles")).filter(file=>file.endsWith("Studio.ts"));assert.equal(files.length,17);for(const file of files){const source=await fs.readFile(path.join("lib/localization/bundles",file),"utf8");const line=source.split("\n").find(line=>line.includes('"studio.recovery.global.description":'));assert.ok(line,file);assert.doesNotMatch(line!,/\{digest\}|CV-/u,file)}})
