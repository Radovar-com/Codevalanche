import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"
import staticStudioConfig from "../../desktop/studio-static/next.config.mjs"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * React Compiler is on only for functions marked "use memo" (desktop/studio-static/next.config.mjs).
 * A compiled function redraws only for props, state and hook results. It keeps the first answer of a
 * plain call such as translateCodevalancheStudio("key"), so after a language switch the old words stay.
 */
const ROOT = path.join(import.meta.dirname, "../..")
const require = createRequire(import.meta.url)
const babel = require("next/dist/compiled/babel/core") as {
  transformSync(source: string, options: object): { code: string } | null
}
type CompilerEvent = { kind: string; fnName?: string | null; detail?: unknown }

function compile(file: string, source: string): { code: string; events: CompilerEvent[] } {
  const events: CompilerEvent[] = []
  const result = babel.transformSync(source, {
    filename: path.join(ROOT, file), configFile: false, babelrc: false,
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [[require.resolve("babel-plugin-react-compiler"), {
      ...staticStudioConfig.reactCompiler,
      panicThreshold: "none",
      logger: { logEvent: (_file: string, event: CompilerEvent) => events.push(event) },
    }]],
  })
  assert.ok(result)
  return { code: result.code, events }
}

const markedFiles = ["app", "components", "hooks", "lib"].flatMap(directory =>
  readdirSync(path.join(ROOT, directory), { recursive: true, encoding: "utf8" })
    .filter(file => /\.tsx?$/u.test(file))
    .map(file => `${directory}/${file.replaceAll("\\", "/")}`))
  .map(file => ({ file, source: readFileSync(path.join(ROOT, file), "utf8") }))
  .filter(({ source }) => /^\s*["']use memo["']/mu.test(source))

/** Functions that read something React cannot see change: the language, the clock, browser storage. */
const UNSEEN_READ = /^(?:translateCodevalancheStudio\w*|formatCodevalancheStudio\w*|readCodevalanche\w*Locale|Date|Math\.random|(?:window\.)?(?:local|session)Storage\..*|(?:Date|performance)\.now)$/u

function unseenReads(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const imported = new Map<string, string>()
  const found: string[] = []
  const reads = (node: ts.Node) => {
    if (ts.isTypeNode(node)) return
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      const name = node.getText(tree)
      const original = imported.get(name) ?? name
      if (UNSEEN_READ.test(original)) {
        found.push(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${original}`)
        return
      }
    }
    ts.forEachChild(node, reads)
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node)) imported.set(node.name.text, (node.propertyName ?? node.name).text)
    if (ts.isBlock(node) && node.statements.some(statement => ts.isExpressionStatement(statement)
      && ts.isStringLiteral(statement.expression) && statement.expression.text === "use memo")) reads(node)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

test("the shipped Studio compiles only the functions marked for it", () => {
  assert.deepEqual(staticStudioConfig.reactCompiler, { compilationMode: "annotation" })
  assert.ok(markedFiles.length > 0)
})

test("the compiler accepts every marked function", () => {
  for (const { file, source } of markedFiles) {
    const { events } = compile(file, source)
    assert.deepEqual(events.filter(event => event.kind !== "CompileSuccess"), [], `${file}: a marked function is silently left as it was`)
    assert.equal(events.length, source.match(/^\s*["']use memo["']/gmu)?.length, file)
  }
})

test("no marked function reads the language, the clock or storage outside React", () => {
  assert.deepEqual(markedFiles.flatMap(({ file, source }) => unseenReads(file, source)), [])
  const wrong = `import { translateCodevalancheStudio as studioT } from "x"; function Title() { "use memo"; return <b>{studioT("a")}</b> }`
  assert.deepEqual(unseenReads("wrong.tsx", wrong), ["wrong.tsx:1 translateCodevalancheStudio"])
})

test("a compiled voice menu keeps its button through parent redraws and still follows the language", async t => {
  const file = "app/studio/_components/CodevalancheComposerVoiceMenu.tsx"
  // The fixture resolves a replaced module's imports from the repository root.
  const compiled = compile(file, readFileSync(path.join(ROOT, file), "utf8")).code
    .replace(/from (["'])(\.{1,2}\/[^"']+)\1/gu, (_all, quote: string, spec: string) =>
      `from ${quote}@/${path.posix.join(path.posix.dirname(file), spec)}${quote}`)
  const commonJs = ts.transpileModule(compiled, { fileName: "menu.tsx", compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "app/studio/_components/CodevalancheComposerVoiceMenu": commonJs,
      "lib/localization/codevalancheStudioLocalization": `
        const React = require("react")
        window.locale = "en"
        const Locale = React.createContext("en")
        exports.Locale = Locale
        exports.useCodevalancheStudioLocalization = () => {
          const locale = React.useContext(Locale)
          return React.useMemo(() => ({ t: key => locale + ":" + key }), [locale])
        }
        exports.translateCodevalancheStudio = key => window.locale + ":" + key`,
      "components/ui/button": `
        const React = require("react")
        window.buttonRenders = 0
        exports.Button = ({ variant, size, ...props }) => { window.buttonRenders++; return React.createElement("button", props) }`,
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { flushSync } from "react-dom"
      import { TooltipProvider } from "@/components/ui/tooltip"
      import { Locale } from "@/lib/localization/codevalancheStudioLocalization"
      import { CodevalancheComposerVoiceMenu } from "@/app/studio/_components/CodevalancheComposerVoiceMenu"
      const nothing = () => {}
      const state = { microphones: null, activeMicrophoneId: null, chooseMicrophone: nothing, agentVoice: null, chooseAgentVoice: nothing,
        canPlaySample: false, naturalVoiceReady: false, playingSample: null, toggleSample: nothing,
        dictationLanguage: { value: "en", label: "English", options: [] }, chooseDictationLanguage: nothing }
      function Page() {
        const [locale, setLocale] = React.useState("en")
        const [, redraw] = React.useReducer(value => value + 1, 0)
        window.setLocale = value => { window.locale = value; flushSync(() => setLocale(value)) }
        window.redraw = () => flushSync(redraw)
        return <Locale value={locale}><TooltipProvider>
          <CodevalancheComposerVoiceMenu open={false} onOpenChange={nothing} state={state} onOpenVoiceSettings={nothing} />
        </TooltipProvider></Locale>
      }
      flushSync(() => createRoot(document.getElementById("root")).render(<Page />))
      window.__ready = true`,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route("**/api/**", route => route.fulfill({ json: { ok: true, settings: {} } }))
  await openCodevalancheChromiumBundle(t, script, { page })
  const button = page.getByTestId("composer-voice-menu")
  assert.equal(await button.getAttribute("aria-label"), "en:studio.voice.menu.open")
  const extra = await page.evaluate(() => {
    const w = window as unknown as { buttonRenders: number; redraw(): void }
    const before = w.buttonRenders
    for (let index = 0; index < 10; index++) w.redraw()
    return w.buttonRenders - before
  })
  assert.equal(extra, 0, "a parent redraw with the same menu does no work in it")
  await page.evaluate(() => (window as unknown as { setLocale(value: string): void }).setLocale("ro"))
  assert.equal(await button.getAttribute("aria-label"), "ro:studio.voice.menu.open")
})
