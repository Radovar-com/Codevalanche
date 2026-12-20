import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { createRequire } from "node:module"
import path from "node:path"
import test, { after, before } from "node:test"

import { injectCodevalanchePreviewInspectorOverlay } from "../../lib/codevalanche/workspace/workspacePreviewInspector.ts"
import {
  CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY,
  isCodevalanchePreviewInspectorFrameMessage,
  type CodevalanchePreviewInspectorFrameMessage,
} from "../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import {
  resolveCodevalancheRuntimeSourceFile,
  resolveCodevalancheVerifiedPreviewSource,
} from "../../lib/codevalanche/workspace/visual/sourceBinding.ts"
import {
  buildCodevalanchePreviewAnnotationChip,
  buildCodevalanchePreviewAnnotationTurnPrompt,
} from "../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"

/**
 * Annotation wave 1 (Maintainer, 17 Dec 2026): the agent gets the file and the line
 * an element was written on, read from what the page's own framework keeps in
 * development, never guessed. Before this the overlay sent no place at all for
 * any of these pages and the host fell back to `app/page.tsx` from the route.
 *
 * The pages below carry exactly what each framework attaches in a development
 * build: React 18's `_debugSource`, React 19's `_debugStack` (resolved through
 * the served module's inline source map), Svelte's `__svelte_meta`, Vue's
 * `__file`; and one page with none of it, which must name nothing.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const RECORDER = `<script>
  window.__messages = [];
  window.addEventListener("message", (event) => {
    if (event.data && event.data.__codevalanchev2PreviewInspector === true) window.__messages.push(event.data);
  });
</script>`

// The served module React 19's stack points into, with an inline map: its
// line 3 column 11 comes from src/components/Card.tsx line 6 column 5.
function vlq(value: number) {
  const digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  let rest = value < 0 ? (-value << 1) | 1 : value << 1
  let out = ""
  do {
    let digit = rest & 31
    rest >>>= 5
    if (rest > 0) digit |= 32
    out += digits[digit]
  } while (rest > 0)
  return out
}
const CARD_MAP = {
  version: 3,
  sources: ["webpack://shop/./src/components/Card.tsx"],
  names: [],
  // line 1: nothing; line 2: col 0 -> source 0 line 1 (0-based); line 3: col 0 -> line 5 col 4, col 20 -> line 8 col 0.
  mappings: ";" + [vlq(0), vlq(0), vlq(1), vlq(0)].join("") + ";" +
    [vlq(0), vlq(0), vlq(4), vlq(4)].join("") + "," + [vlq(20), vlq(0), vlq(3), vlq(-4)].join(""),
}
const CARD_MODULE = [
  "// served module",
  "export function helper() {}",
  "export function Card() { return jsx('button', {}) }",
  "//# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(CARD_MAP)).toString("base64"),
].join("\n")

const PAGE = (port: number) => `<!doctype html><html><head><meta charset="utf-8"><title>source</title>${RECORDER}</head>
<body style="margin:0">
<button id="react18" style="margin:20px">React 18</button>
<button id="react19" style="margin:20px">React 19</button>
<p id="svelte" style="margin:20px">Svelte</p>
<p id="vue" style="margin:20px">Vue</p>
<p id="plain" style="margin:20px">Plain</p>
<script>
  function BuyButton() {}
  function InnerLayoutRouter() {}
  function ProductCard() {}
  const r18 = document.getElementById("react18");
  r18.__reactFiber$abc = {
    type: "button",
    _debugSource: { fileName: "C:\\\\work\\\\shop\\\\src\\\\components\\\\BuyButton.tsx", lineNumber: 12, columnNumber: 5 },
    return: { type: BuyButton, memoizedProps: { label: "Buy now", sessionToken: "private-token", value: "private-value", size: "lg", disabled: false, onClick() {}, style: {} },
      return: { type: InnerLayoutRouter, return: { type: ProductCard, return: null } } },
  };
  function Card() {}
  const stack = "Error: react-stack-top-frame\\n" +
    "    at exports.jsxDEV (http://127.0.0.1:${port}/node_modules/.vite/deps/react_jsx-dev-runtime.js:250:12)\\n" +
    "    at Card (http://127.0.0.1:${port}/assets/card.js:3:11)\\n" +
    "    at react-stack-bottom-frame (http://127.0.0.1:${port}/node_modules/.vite/deps/react-dom_client.js:1:1)";
  document.getElementById("react19").__reactFiber$xyz = { type: "button", _debugStack: { stack }, return: { type: Card, return: null } };
  document.getElementById("svelte").__svelte_meta = { loc: { file: "src/routes/+page.svelte", line: 4, column: 2, char: 51 } };
  document.getElementById("vue").__vueParentComponent = { type: { __file: "/home/dev/site/src/components/Hello.vue", name: "Hello" }, parent: null };
</script></body></html>`

type Browser = import("playwright").Browser
type Page = import("playwright").Page

let server: Server
let browser: Browser
let baseUrl = ""

before(async () => {
  const sharedModules = process.env.CODEVALANCHE_SHARED_NODE_MODULES?.trim() || path.join(REPO_ROOT, "node_modules")
  const { chromium } = createRequire(path.join(sharedModules, "annotate-source.cjs"))("playwright") as typeof import("playwright")
  server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    if (pathname === "/assets/card.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" })
      response.end(CARD_MODULE)
      return
    }
    const address = server.address()
    const port = address && typeof address === "object" ? address.port : 0
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end(injectCodevalanchePreviewInspectorOverlay(PAGE(port)))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  baseUrl = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({ headless: true })
})

after(async () => {
  await browser?.close()
  await new Promise<void>((resolve) => server?.close(() => resolve()))
})

async function readMessages(page: Page): Promise<CodevalanchePreviewInspectorFrameMessage[]> {
  const raw = await page.evaluate(() => (window as typeof window & { __messages?: unknown[] }).__messages ?? [])
  return raw.filter(isCodevalanchePreviewInspectorFrameMessage)
}

async function waitFor<T extends CodevalanchePreviewInspectorFrameMessage["type"]>(page: Page, type: T, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = (await readMessages(page)).find((message) => message.type === type)
    if (match) return match as Extract<CodevalanchePreviewInspectorFrameMessage, { type: T }>
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return null
}

async function pick(selector: string) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(baseUrl + "/")
  assert.ok(await waitFor(page, "ready"))
  await page.evaluate((key) => window.postMessage({ [key]: true, type: "set_enabled", enabled: true, previewKey: "k" }, "*"), CODEVALANCHE_PREVIEW_INSPECTOR_MESSAGE_KEY)
  await page.click(selector)
  const selected = await waitFor(page, "element_selected")
  assert.ok(selected, "the pick is reported")
  return { page, evidence: selected.evidence, errors }
}

test("React 18: the element's own debug source names its file, line and column, with its components and simple props", async () => {
  const { page, evidence, errors } = await pick("#react18")
  assert.deepEqual(evidence.sourceLocation, { file: "C:/work/shop/src/components/BuyButton.tsx", line: 12, column: 5 })
  assert.equal(evidence.component, "BuyButton")
  // Next's router wrapper is the framework's, not a name anyone wrote.
  assert.deepEqual(evidence.componentStack, ["BuyButton", "ProductCard"])
  assert.deepEqual(evidence.props, [
    { name: "label", value: "Buy now" },
    { name: "size", value: "lg" },
    { name: "disabled", value: "false" },
  ])
  assert.deepEqual(errors, [])
  await page.close()
})

test("React 19: the jsx() stack is read back through the served module's source map to the original file and line", async () => {
  const { page, evidence, errors } = await pick("#react19")
  assert.equal(evidence.sourceLocation, null, "nothing synchronous to read")
  const late = await waitFor(page, "element_source")
  assert.ok(late, "the place arrives after the pick")
  assert.equal(late.pickId, evidence.pickId)
  assert.deepEqual(late.sourceLocation, { file: "src/components/Card.tsx", line: 6, column: 5 })
  assert.deepEqual(errors, [])
  await page.close()
})

test("Svelte and Vue: their dev metadata names the file (Svelte 4's zero-based line counted from 1)", async () => {
  const svelte = await pick("#svelte")
  assert.deepEqual(svelte.evidence.sourceLocation, { file: "src/routes/+page.svelte", line: 5, column: 3 })
  await svelte.page.close()
  const vue = await pick("#vue")
  assert.deepEqual(vue.evidence.sourceLocation, { file: "/home/dev/site/src/components/Hello.vue", line: null, column: null })
  assert.deepEqual(vue.evidence.componentStack, ["Hello"])
  await vue.page.close()
})

test("a page that keeps nothing names nothing, now or later", async () => {
  const { page, evidence } = await pick("#plain")
  assert.equal(evidence.sourceLocation, null)
  assert.equal(evidence.componentStack, null)
  assert.equal(await waitFor(page, "element_source", 600), null)
  await page.close()
})

test("the host names a page's path only once the workspace has it, trailing parts first, never a dependency or a climb out", async () => {
  const files = new Set(["src/components/BuyButton.tsx", "src/routes/+page.svelte", "app/page.tsx"])
  const probes: string[] = []
  const fileExists = async (relativePath: string) => {
    probes.push(relativePath)
    return files.has(relativePath)
  }
  assert.equal(await resolveCodevalancheRuntimeSourceFile("C:/work/shop/src/components/BuyButton.tsx", fileExists), "src/components/BuyButton.tsx")
  assert.equal(await resolveCodevalancheRuntimeSourceFile("/src/routes/+page.svelte", fileExists), "src/routes/+page.svelte")
  assert.equal(await resolveCodevalancheRuntimeSourceFile("node_modules/ui/Button.tsx", fileExists), null)
  assert.equal(await resolveCodevalancheRuntimeSourceFile("../secret/App.tsx", fileExists), null)
  assert.equal(await resolveCodevalancheRuntimeSourceFile("src/styles/app.css", fileExists), null)
  assert.equal(await resolveCodevalancheRuntimeSourceFile("src/Missing.tsx", fileExists), null)
  assert.ok(probes.every((probe) => !probe.includes("..") && !probe.includes("node_modules")))

  // The page's own place beats the route guess, which still answers when the page keeps nothing.
  const verified = await resolveCodevalancheVerifiedPreviewSource({
    pageRoute: "/",
    preview: { runtimeKind: "next" },
    sourceLocation: { file: "C:/work/shop/src/components/BuyButton.tsx", line: 12, column: 5 },
    component: "BuyButton",
    fileExists,
  })
  assert.deepEqual(verified, { path: "src/components/BuyButton.tsx", line: 12, column: 5, component: "BuyButton", confidence: "runtime" })
  const guessed = await resolveCodevalancheVerifiedPreviewSource({ pageRoute: "/", preview: { runtimeKind: "next" }, sourceLocation: null, fileExists })
  assert.equal(guessed?.confidence, "route_file")
})

test("the agent's turn carries the file and line, the components and the simple props", () => {
  const chip = buildCodevalanchePreviewAnnotationChip({
    id: "a1",
    evidence: {
      ariaLabel: null, className: null, id: null, pageRoute: "/", role: null, selector: "#react18", tagName: "button", text: "Buy now",
      rect: { left: 20, top: 20, width: 80, height: 30 },
      viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
      component: "BuyButton",
      componentStack: ["BuyButton", "ProductCard"],
      props: [{ name: "label", value: "Buy now" }, { name: "apiKey", value: "private-key" }, { name: "size", value: "lg" }],
    },
    previewKey: "k",
    pageUrl: "http://localhost:3000/",
    createdAt: "2026-12-17T00:00:00.000Z",
  })
  const prompt = buildCodevalanchePreviewAnnotationTurnPrompt({
    message: "Make it bigger",
    chips: [{ ...chip, source: { path: "src/components/BuyButton.tsx", line: 12, column: 5, component: "BuyButton", confidence: "runtime" } }],
  })
  const external = buildCodevalanchePreviewAnnotationTurnPrompt({ message: "Tidy", chips: [{ ...chip, pageUrl: "https://example.com/" }] })
  assert.doesNotMatch(external, /- props:|private-key/u)
  assert.doesNotMatch(prompt, /private-key/u)
  assert.match(prompt, /\n- components: BuyButton < ProductCard\n/)
  assert.match(prompt, /\n- props: label="Buy now" size="lg"\n/)
  assert.match(prompt, /\n- source: src\/components\/BuyButton\.tsx:12:5 \(BuyButton\)(?:\n|$)/)
})

test("wave 2: the turn says where the element sits and what went wrong around it, and says nothing when nothing did", () => {
  const base = {
    ariaLabel: null, className: null, id: null, pageRoute: "/", role: null, selector: "#later", tagName: "button", text: "Later",
    rect: { left: 20, top: 20, width: 80, height: 30 },
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
  }
  const build = (evidence: Record<string, unknown>) => buildCodevalanchePreviewAnnotationTurnPrompt({
    message: "Fix it",
    chips: [buildCodevalanchePreviewAnnotationChip({ id: "a1", evidence: { ...base, ...evidence }, previewKey: "k", pageUrl: "http://localhost:3000/", createdAt: "2026-12-17T00:00:00.000Z" })],
  })
  const prompt = build({ parent: "div#row, child 2 of 2", pageErrors: ["Cart total is NaN", "x\nfake: line"], failedRequests: ["500 /api/cart"] })
  assert.match(prompt, /\n- parent: div#row, child 2 of 2\n/)
  assert.match(prompt, /\n- page-errors: Cart total is NaN \| x fake: line\n/, "a page's text never starts a line of its own")
  assert.match(prompt, /\n- failed-requests: 500 \/api\/cart(?:\n|$)/)
  const quiet = build({ parent: null, pageErrors: null, failedRequests: [] })
  assert.doesNotMatch(quiet, /- (parent|page-errors|failed-requests):/)
})
