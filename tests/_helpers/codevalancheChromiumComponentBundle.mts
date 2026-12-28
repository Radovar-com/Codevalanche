/**
 * A tiny CommonJS bundle of REAL product components for a Chromium test page
 * (lot C, lane C1). The components and every module they import are compiled
 * from the repository as they are; React and Radix come from node_modules, each
 * resolved the way Node resolves it from the file that asked. Only what a test
 * names in `stubs` is replaced -- a module a test did not think about is loaded
 * for real, or the bundle fails loudly naming it.
 *
 *   stubsBySpec    exact import specifiers ("lucide-react", "next/navigation")
 *   stubsByModule  repository modules by path without extension
 *                  ("lib/localization/codevalancheStudioLocalization"), whatever
 *                  spelling reached them (`@/`, a relative path, with or
 *                  without the `.ts` extension)
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { readFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import path from "node:path"
import type { TestContext } from "node:test"

import { chromium, type Browser, type Page } from "@playwright/test"
import ts from "typescript"
import { commonJsModuleRequests, requiresCommonJsTranspile, rewriteCommonJsModuleRequests } from "./astra135CommonJsImports.mts"
import { browserImportMetaTransformer } from "./astra135BrowserImportMeta.mts"
import { resolveBrowserFixturePackage } from "./astra135BrowserPackageResolution.mts"

import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../helpers/localizedTexts.mts"
import { parseCodevalancheJsonText } from "../../lib/jsonText.ts"

export const CODEVALANCHE_TEST_REPO_ROOT = path.join(import.meta.dirname, "..", "..")

/** A real Studio bundle behind the same translate contract the product uses. */
export function createCodevalancheStudioTranslatorStub(messages: Record<string, unknown>, locale: string): string {
  return `
  const COPY = ${JSON.stringify(messages)};
  function translate(key, values) {
    let text = COPY[key];
    if (text && typeof text === "object") text = text[new Intl.PluralRules("${locale}").select(Number(values && values.count))] ?? text.other;
    if (typeof text !== "string") return key;
    for (const [name, value] of Object.entries(values || {})) text = text.split("{" + name + "}").join(String(value));
    return text;
  }
  exports.translateCodevalancheStudio = translate;
  exports.useCodevalancheStudioTranslator = () => translate;
  const translator = { t: translate, has: key => Object.hasOwn(COPY, key), locale: "${locale}", formattingLocale: "${locale === "en" ? "en-US" : locale}" };
  exports.useCodevalancheStudioLocalization = () => ({ translator, t: translate });
  exports.readCodevalancheStudioFormattingLocale = () => translator.formattingLocale;
  exports.formatCodevalancheStudioNumber = value => new Intl.NumberFormat(translator.formattingLocale).format(value);
  exports.formatCodevalancheStudioDateTime = value => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(translator.formattingLocale, {dateStyle: "medium", timeStyle: "short"}).format(date) : String(value);
  };
  // #191: the display-message helpers the failure bars call (a key, a plain string, or a worded failure).
  exports.createCodevalancheStudioMessage = (key, values) => values ? { key, values } : { key };
  exports.isCodevalancheStudioMessage = value => typeof value === "object" && value !== null && "key" in value;
  exports.isCodevalancheStudioFailureDisplay = value => typeof value === "object" && value !== null && "sentence" in value;
  exports.translateCodevalancheStudioMessage = message => translate(message.key, message.values);
  exports.translateCodevalancheStudioDisplayMessage = message => exports.isCodevalancheStudioFailureDisplay(message) ? message.sentence : exports.isCodevalancheStudioMessage(message) ? translate(message.key, message.values) : message;
`
}

/** The real English Studio copy behind the same translate contract the product uses. */
export const CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB = createCodevalancheStudioTranslatorStub(CODEVALANCHE_STUDIO_MESSAGES_EN, "en")

/** The real Romanian Studio copy: for the cases that must prove the sentence is the reader's language. */
export const CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB = createCodevalancheStudioTranslatorStub(CODEVALANCHE_STUDIO_MESSAGES_RO, "ro")

export const CODEVALANCHE_ICON_STUB = `
  const React = require("react");
  module.exports = new Proxy({}, { get: (_target, name) => name === "__esModule" ? true : (props) => React.createElement("svg", { "data-icon": String(name), "aria-hidden": "true", className: props && props.className }) });
`

/**
 * `git show <revision>:<file>` for a pinned commit. A commit id names immutable content, so the bytes are read once
 * per test process instead of once per mounted case (each is a git process). Anything that is not a commit id (a
 * branch, `HEAD`, an index path) can move and is read every time.
 */
const committedSources = new Map<string, string>()
/**
 * A pinned baseline from history the public repository does not carry (its history starts at the first
 * source release) is kept, byte for byte, under tests/fixtures/historical-sources/<revision>/<file>.txt.
 */
function readArchivedSource(revision: string, file: string): string | undefined {
  try {
    return readFileSync(path.join(CODEVALANCHE_TEST_REPO_ROOT, "tests", "fixtures", "historical-sources", revision, `${file}.txt`), "utf8")
  } catch {
    return undefined
  }
}

export function readCommittedSource(revision: string, file: string): string {
  const read = () => readArchivedSource(revision, file) ?? execFileSync("git", ["show", `${revision}:${file}`], { cwd: CODEVALANCHE_TEST_REPO_ROOT, encoding: "utf8" })
  if (!/^[0-9a-f]{7,40}$/u.test(revision)) return read()
  const key = `${revision}:${file}`
  let source = committedSources.get(key)
  if (source === undefined) {
    source = read()
    committedSources.set(key, source)
  }
  return source
}

const committedTrees = new Map<string, Set<string>>()
/** Whether a pinned revision has the file: a base build resolves against its own tree, not today's. */
function committedFileExists(revision: string, file: string): boolean {
  let tree = committedTrees.get(revision)
  if (!tree) {
    tree = new Set(execFileSync("git", ["ls-tree", "-r", "--name-only", revision], { cwd: CODEVALANCHE_TEST_REPO_ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\n"))
    if (/^[0-9a-f]{7,40}$/u.test(revision)) committedTrees.set(revision, tree)
  }
  return tree.has(path.relative(CODEVALANCHE_TEST_REPO_ROOT, file).replace(/\\/gu, "/"))
}

export type CodevalancheChromiumBundleInput = {
  entry: string
  stubsBySpec?: Record<string, string>
  stubsByModule?: Record<string, string>
  /** Packages whose real Node exports are needed when the fixture renders in a server VM. */
  serverPackageExports?: ReadonlySet<string>
  /** Optional immutable source graph for before/after evidence; never changes the working checkout. */
  sourceRevision?: string
}

/**
 * Every mount of a component fixture re-reads the same repository modules and
 * hands the same bytes to the TypeScript transpiler (hundreds of files per
 * mount, ~10 mounts per test file). A transpile is a pure function of the file
 * name and the exact source text, so the result is kept for the life of the
 * test process. The cache is keyed by file AND the full source text: an edited,
 * mutated or stubbed source can never be served a stale transpile.
 */
const transpileCache = new Map<string, Map<string, string>>()
const TRANSPILE_VARIANTS_PER_FILE = 16

function transpile(file: string, source: string): string {
  let variants = transpileCache.get(file)
  const cached = variants?.get(source)
  if (cached !== undefined) return cached
  const output = ts.transpileModule(source, {
    transformers: { before: [browserImportMetaTransformer] },
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: file.replace(/\.m([jt])s$/u, ".$1s"),
  }).outputText
  if (variants === undefined) transpileCache.set(file, variants = new Map())
  if (variants.size >= TRANSPILE_VARIANTS_PER_FILE) variants.delete(variants.keys().next().value as string)
  variants.set(source, output)
  return output
}

/**
 * The texts of every language but English are over 60 MB, and a page reads one language at most. The built
 * script holds them all, so it works in any page; openCodevalancheChromiumBundle takes the marked ones out
 * and answers a language's file when the app loads it.
 */
const TRANSLATED_TEXT = /^lib\/localization\/texts\/((?!en\/)[^/]+\/[^/]+\.json)$/u
const MARKED_TEXT = /^\/\* texts (\S+) \*\/\nmodule\.exports = [^\n]*;/gmu

/**
 * A test that writes its own page adds the script through this: the texts of every language with it would close
 * Chromium. Reading a language other than English then needs the /__texts route.
 */
export function requestTextsWhenLoaded(script: string): string {
  return script.replace(MARKED_TEXT, (_, file: string) => `
    const request = new XMLHttpRequest();
    request.open("GET", ${JSON.stringify(`/__texts/${file}`)}, false);
    request.send();
    if (request.status !== 200) throw new Error(${JSON.stringify(`the page does not serve the texts ${file}`)});
    module.exports = JSON.parse(request.responseText);`)
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile()
  } catch {
    return false
  }
}

export async function buildCodevalancheChromiumBundle(input: CodevalancheChromiumBundleInput, moduleMap?: Record<string, string>): Promise<string> {
  const stubsBySpec = input.stubsBySpec ?? {}
  const stubsByModule = input.stubsByModule ?? {}
  const factories = new Map<string, string>()
  const tables = new Map<string, Record<string, string>>()

  async function add(id: string, code: string, from: string | null): Promise<void> {
    if (factories.has(id)) return
    factories.set(id, code)
    const table: Record<string, string> = {}
    tables.set(id, table)
    for (const { specifier: spec } of commonJsModuleRequests(code)) {
      if (spec in table) continue
      table[spec] = await resolve(spec, from)
    }
  }

  async function loadRepositoryFile(absolute: string): Promise<string> {
    const moduleId = path.relative(CODEVALANCHE_TEST_REPO_ROOT, absolute).replace(/\\/gu, "/").replace(/\.(tsx|ts|js|mjs|cjs|json)$/u, "")
    if (moduleId in stubsByModule) {
      const id = `stub-module:${moduleId}`
      await add(id, stubsByModule[moduleId]!, null)
      return id
    }
    // The factory already owns the source for this build, including cycles.
    if (factories.has(absolute)) return absolute
    const source = input.sourceRevision
      ? readCommittedSource(input.sourceRevision, path.relative(CODEVALANCHE_TEST_REPO_ROOT, absolute).replace(/\\/gu, "/"))
      : await fs.readFile(absolute, "utf8")
    const text = input.sourceRevision ? null : TRANSLATED_TEXT.exec(moduleId + path.extname(absolute))
    const code = absolute.endsWith(".json")
      ? `${text ? `/* texts ${text[1]} */\n` : ""}module.exports = ${JSON.stringify(parseCodevalancheJsonText(source))};`
      : requiresCommonJsTranspile(absolute, source) ? transpile(absolute, source) : source
    await add(absolute, code, absolute)
    return absolute
  }

  async function resolveRepositoryPath(base: string): Promise<string> {
    const candidates = /\.(tsx|ts|js|mjs|cjs|json)$/u.test(base)
      ? [base]
      : [`${base}.tsx`, `${base}.ts`, `${base}.js`, path.join(base, "index.tsx"), path.join(base, "index.ts")]
    for (const candidate of candidates) {
      if (input.sourceRevision ? committedFileExists(input.sourceRevision, candidate) : await isFile(candidate)) return candidate
    }
    // A stubbed module needs no file at the pinned revision: its stub stands in for it.
    const stubbed = candidates.find(candidate => path.relative(CODEVALANCHE_TEST_REPO_ROOT, candidate).replace(/\\/gu, "/").replace(/\.(tsx|ts|js|mjs|cjs|json)$/u, "") in stubsByModule)
    if (stubbed) return stubbed
    throw new Error(`unresolved repository module ${base}`)
  }

  async function resolve(spec: string, from: string | null): Promise<string> {
    if (spec.startsWith("node:") && !(spec in stubsBySpec)) {
      throw new Error(`browser bundle reached Node-only import ${spec} from ${from ?? "entry"}; isolate the server/native boundary, not the renderer`)
    }
    if (spec in stubsBySpec) {
      const id = `stub:${spec}`
      await add(id, stubsBySpec[spec]!, null)
      return id
    }
    // A stylesheet a component imports (KaTeX's, loaded with its formulas) is
    // the app bundler's business; in this fixture it is an empty module.
    if (/\.css$/u.test(spec)) {
      const id = `stub-css:${spec}`
      await add(id, "", null)
      return id
    }
    if (spec.startsWith("@/")) {
      return loadRepositoryFile(await resolveRepositoryPath(path.join(CODEVALANCHE_TEST_REPO_ROOT, spec.slice(2))))
    }
    if (spec.startsWith(".")) {
      const base = path.resolve(path.dirname(from ?? path.join(CODEVALANCHE_TEST_REPO_ROOT, "package.json")), spec)
      // Junctions resolve packages outside the worktree. Package-relative ESM
      // still needs transpilation, even when its physical drive/path differs.
      if (!base.split(path.sep).includes("node_modules")) {
        return loadRepositoryFile(await resolveRepositoryPath(base))
      }
    }
    // ESM markdown dependencies use package-private imports. Their default
    // targets are the package's browser implementations (the Node condition
    // would pull filesystem/path APIs into this Chromium fixture).
    if (spec.startsWith("#") && from) {
      let directory = path.dirname(from)
      while (directory !== path.dirname(directory)) {
        const manifest = path.join(directory, "package.json")
        if (await isFile(manifest)) {
          const pkg = JSON.parse(await fs.readFile(manifest, "utf8"))
          const target = pkg.imports?.[spec]
          const browserTarget = typeof target === "string" ? target : target?.browser ?? target?.default
          if (typeof browserTarget === "string") {
            const absolute = path.resolve(directory, browserTarget)
            if (factories.has(absolute)) return absolute
            await add(absolute, transpile(absolute, await fs.readFile(absolute, "utf8")), absolute)
            return absolute
          }
        }
        directory = path.dirname(directory)
      }
      throw new Error(`unresolved browser package import ${spec} from ${from}`)
    }
    const requester = from ?? path.join(CODEVALANCHE_TEST_REPO_ROOT, "package.json")
    const absolute = input.serverPackageExports?.has(spec)
      ? createRequire(requester).resolve(spec)
      : resolveBrowserFixturePackage(spec, requester)
    if (factories.has(absolute)) return absolute
    const source = await fs.readFile(absolute, "utf8")
    await add(absolute, requiresCommonJsTranspile(absolute, source) ? transpile(absolute, source) : source, absolute)
    return absolute
  }

  await add("entry", transpile("entry.tsx", input.entry), path.join(CODEVALANCHE_TEST_REPO_ROOT, "package.json"))
  if (moduleMap) {
    const runtimeRequire = createRequire(path.join(CODEVALANCHE_TEST_REPO_ROOT, 'package.json'))
    const externalIds = new Map(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'scheduler'].map(spec => [runtimeRequire.resolve(spec), spec]))
    for (const [id, code] of factories) {
      if (id === 'entry' || externalIds.has(id)) continue
      moduleMap[id] = rewriteCommonJsModuleRequests(code, (spec) => {
        const target = tables.get(id)![spec]!
        return externalIds.get(target) ?? target
      })
    }
    return ''
  }
  const definitions = [...factories].map(([id, code]) =>
    `${JSON.stringify(id)}: function (module, exports, require) {\n${code}\n}`).join(",\n")
  return `
    (() => {
      globalThis.process = { env: { NODE_ENV: "production" } };
      const definitions = {${definitions}};
      const tables = ${JSON.stringify(Object.fromEntries(tables))};
      const cache = {};
      function load(id) {
        if (cache[id]) return cache[id].exports;
        const module = { exports: {} };
        cache[id] = module;
        const table = tables[id] || {};
        definitions[id](module, module.exports, (spec) => {
          const target = table[spec];
          if (!target) throw new Error("unmapped require " + spec + " from " + id);
          return load(target);
        });
        return module.exports;
      }
      load("entry");
    })();
  `
}

const PAGE_PART_CHARACTERS = 4 * 1024 * 1024

/**
 * Chromium closes when one answered request passes 100 MB, base64 included. A fixture that reaches the
 * languages carries the texts of all of them, so a large script travels in parts and the page joins them.
 * A small one stays inline: no parts.
 */
function splitCodevalancheBundleForPage(script: string): string[] {
  if (script.length <= PAGE_PART_CHARACTERS * 4) return []
  return Array.from({ length: Math.ceil(script.length / PAGE_PART_CHARACTERS) }, (_, index) =>
    script.slice(index * PAGE_PART_CHARACTERS, (index + 1) * PAGE_PART_CHARACTERS))
}

/**
 * Opens the bundle in a real headless Chromium. The page is served from a
 * synthetic origin so `fetch` and relative URLs behave like the product's;
 * the test answers the requests it expects through `page.route`.
 */
export async function openCodevalancheChromiumBundle(
  t: TestContext,
  builtScript: string,
  options: { origin?: string; viewport?: { width: number; height: number }; fakeClock?: boolean; fixedTime?: string; browser?: Browser; page?: Page; initialCss?: string; language?: string; direction?: "ltr" | "rtl"; theme?: "light" | "dark" } = {},
): Promise<{ page: Page; errors: string[] }> {
  const origin = options.origin ?? "http://codevalanche-component.test"
  const script = requestTextsWhenLoaded(builtScript)
  const parts = splitCodevalancheBundleForPage(script)
  const attribute = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
  const attributes = `${options.language === undefined ? "" : ` lang="${attribute(options.language)}"`}${options.direction === undefined ? "" : ` dir="${options.direction}"`}${options.theme === undefined ? "" : ` class="${options.theme === "dark" ? "dark" : ""}"`}`
  const html = `<!doctype html><html${attributes}><head><meta charset="utf-8">${options.initialCss === undefined ? "" : `<style>${options.initialCss.replaceAll("</style", "<\\/style")}</style>`}</head><body style="margin:0;height:100vh"><div id="root"></div>${parts.length === 0
    ? `<script>${script.replaceAll("</script", "<\\/script")}</script>`
    : `${parts.map((_, index) => `<script src="/__bundle-part-${index}.js"></script>`).join("")}<script>{ const script = document.createElement("script"); script.textContent = globalThis.__bundleParts.join(""); delete globalThis.__bundleParts; document.body.append(script); script.remove() }</script>`}</body></html>`
  const browser = options.browser ?? options.page?.context().browser() ?? await chromium.launch({ headless: true })
  if (!options.browser && !options.page) t.after(() => browser.close())
  // A page of its own context (what browser.newPage makes too), so tools that ask for the context -- axe -- can.
  const page = options.page ?? await (await browser.newContext({ viewport: options.viewport ?? { width: 1000, height: 700 } })).newPage()
  // A test that waits on a product timer (a 2.5 s / 5 s poll) asks for a controllable page clock instead of waiting
  // the delay out: it keeps running naturally and moves only when the test calls `page.clock.runFor`.
  if (options.fakeClock) await page.clock.install()
  if (options.fixedTime) await page.clock.setFixedTime(new Date(options.fixedTime))
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text().slice(0, 400)} (${message.location().url})`)
  })
  await page.route(`${origin}/`, (route) => route.fulfill({ contentType: "text/html", body: html }))
  await page.route(`${origin}/app-icons/*.svg`, (route) => route.fulfill({
    contentType: "image/svg+xml",
    path: path.join(CODEVALANCHE_TEST_REPO_ROOT, "public", "app-icons", path.basename(new URL(route.request().url()).pathname)),
  }))
  if (parts.length > 0) await page.route(`${origin}/__bundle-part-*.js`, (route) => route.fulfill({
    contentType: "text/javascript; charset=utf-8",
    body: `(globalThis.__bundleParts ??= []).push(${JSON.stringify(parts[Number(/part-(\d+)\.js$/u.exec(route.request().url())![1])])})`,
  }))
  await page.route(`${origin}/__texts/**`, async (route) => {
    const file = `lib/localization/texts/${new URL(route.request().url()).pathname.slice("/__texts/".length)}`
    if (!TRANSLATED_TEXT.test(file)) return route.fulfill({ status: 404 })
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(parseCodevalancheJsonText(await fs.readFile(path.join(CODEVALANCHE_TEST_REPO_ROOT, file), "utf8"))),
    })
  })
  // The only public asset globals.css names: the boot cover paints the real mark as a CSS mask.
  await page.route(`${origin}/codevalanche-mark.svg`, (route) => route.fulfill({
    contentType: "image/svg+xml",
    path: path.join(CODEVALANCHE_TEST_REPO_ROOT, "public", "codevalanche-mark.svg"),
  }))
  // A bare web link in an answer asks the image proxy for its site's favicon.
  // Unless a test answers that itself (a later route wins), it gets a
  // placeholder too small to be an icon, so the link falls back to its globe
  // with no failed request in the console.
  await page.route((url) => url.origin === origin && url.pathname === "/api/codevalanche-desktop/image-proxy"
    && /\/favicon\.ico$/u.test(url.searchParams.get("url") ?? ""), (route) => route.fulfill({
    contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
  }))
  await page.goto(`${origin}/`)
  try {
    await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true)
  } catch (error) {
    if (errors.length) throw new Error(`component fixture failed before ready: ${errors.join("; ")}`, { cause: error })
    throw error
  }
  assert.deepEqual(errors, [], "the real components must load without errors")
  return { page, errors }
}
