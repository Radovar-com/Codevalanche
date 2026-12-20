import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { TestContext } from "node:test"
import postcss from "postcss"
import tailwind from "@tailwindcss/postcss"
import {execFileSync} from "node:child_process"
import ts from "typescript"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, readCommittedSource, CODEVALANCHE_TEST_REPO_ROOT, type CodevalancheChromiumBundleInput } from "./codevalancheChromiumComponentBundle.mts"

let cssPromise: Promise<string> | undefined
export function motionRegressionCss(): Promise<string> {
  return cssPromise ??= (async () => {
    const from = path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/globals.css")
    const source = await fs.readFile(from, "utf8")
    return (await postcss([tailwind({ optimize: false })]).process(source, { from })).css
  })()
}

/**
 * The page stylesheet is compiled from the CURRENT sources only. A historical
 * component mounted beside (or instead of) the current one can carry utilities
 * no current source spells any more -- Astra 111 turned literal sizes such as
 * `min-w-[8rem]` or `h-[1.15rem]` into tokens -- and would then be measured
 * unstyled. This compiles the utilities of the historical files at `sha`, and
 * keeps only the rules the page stylesheet does not already carry, so an
 * element of the current tree (whose classes are all in the page stylesheet)
 * keeps its exact cascade.
 */
const baselineOnlyUtilityCss = new Map<string, Promise<string>>()
export function compileBaselineOnlyUtilityCss(sha: string, files: readonly string[]): Promise<string> {
  const key = `${sha}:${[...files].sort().join("|")}`
  let compiled = baselineOnlyUtilityCss.get(key)
  if (compiled === undefined) baselineOnlyUtilityCss.set(key, compiled = (async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-baseline-utilities-"))
    try {
      await Promise.all(files.map((file, index) => fs.writeFile(path.join(directory, `${index}-${path.basename(file)}`), readCommittedSource(sha, file))))
      const input = `@import "tailwindcss/theme.css" layer(theme) theme(reference);\n@import "tailwindcss/utilities.css" layer(utilities) source(none);\n@source ${JSON.stringify(directory.replace(/\\/gu, "/"))};\n`
      const result = await postcss([tailwind({ optimize: false })]).process(input, { from: path.join(CODEVALANCHE_TEST_REPO_ROOT, "app", "baseline-utilities.css") })
      const present = new Set<string>()
      postcss.parse(await motionRegressionCss()).walkRules((rule) => { present.add(rule.selector) })
      result.root.walkRules((rule) => { if (present.has(rule.selector)) rule.remove() })
      return result.root.toString()
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })())
  return compiled
}

type MotionRegressionOpenOptions = {
  origin?: string
  viewport?: { width: number; height: number }
  theme?: "light" | "dark"
  direction?: "ltr" | "rtl"
  language?: string
  fakeClock?: boolean
  baselineUtilities?: { sha: string; files: readonly string[] }
}

export async function mountMotionRegression(t: TestContext, input: CodevalancheChromiumBundleInput,
  options: MotionRegressionOpenOptions & { baselineFiles?: readonly string[]; baselineSha?: string } = {}) {
  const baselineModules: Record<string,string> = {}
  if(process.env.CODEVALANCHE_REMEDIATION_BASELINE === "1")for(const file of options.baselineFiles ?? []) {
    const source=execFileSync("git",["show",`${options.baselineSha??"a85cb47f03be128098cf820b0096c47af404642b"}:${file}`],{cwd:CODEVALANCHE_TEST_REPO_ROOT,encoding:"utf8"})
    baselineModules[file.replace(/\.(tsx|ts)$/u,"")]=ts.transpileModule(source,{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,esModuleInterop:true},fileName:file}).outputText.replace(/require\((['"])(\.[^'"]+)\1\)/gu,(_match,quote,relative)=>`require(${quote}@/${path.posix.normalize(path.posix.join(path.posix.dirname(file),relative))}${quote})`)
  }
  const script = await buildCodevalancheChromiumBundle({...input,stubsByModule:{...input.stubsByModule,...baselineModules}})
  return openMotionRegressionBundle(t, script, options)
}

export async function openMotionRegressionBundle(t: TestContext, script: string, options: MotionRegressionOpenOptions = {}) {
  const fixture = await openCodevalancheChromiumBundle(t, script, options)
  await fixture.page.addStyleTag({ content: await motionRegressionCss() })
  if (options.baselineUtilities) await fixture.page.addStyleTag({ content: await compileBaselineOnlyUtilityCss(options.baselineUtilities.sha, options.baselineUtilities.files) })
  return fixture
}
