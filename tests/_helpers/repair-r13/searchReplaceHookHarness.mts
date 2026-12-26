import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import ts from "typescript"
import * as studioLocalization from "../../../lib/localization/codevalancheStudioLocalization.ts"
import * as displayFormat from "../../../lib/localization/codevalancheDisplayFormat.ts"

// Prepared, never executed during READ-ONLY-TESTS. Loads WHOLE production
// modules, without extracting declarations or asserting on source text.
// The hook host substitutes only React scheduling; reducers/callbacks stay real.
const runtimeRequire = createRequire(import.meta.url)
export function loadWholeModule(file: string, mocks: Record<string, any> = {}) {
  const root = path.resolve(import.meta.dirname, "..", "..", "..")
  const cache = new Map<string, { exports: any }>()
  function load(target: string): any {
    // Keep localization's native dynamic imports out of the CommonJS compiler.
    // These are the real ports; only React scheduling is substituted by callers.
    if (target === path.join(root, "lib/localization/codevalancheStudioLocalization.ts")) return studioLocalization
    if (target === path.join(root, "lib/localization/codevalancheDisplayFormat.ts")) return displayFormat
    if (target.endsWith(".json")) return JSON.parse(fs.readFileSync(target, "utf8"))
    if (cache.has(target)) return cache.get(target)!.exports
    // A JSON contract imported by a production module is data, not code.
    if (target.endsWith(".json")) { const parsed = { exports: JSON.parse(fs.readFileSync(target, "utf8")) }; cache.set(target, parsed); return parsed.exports }
    const module = { exports: {} as any }
    cache.set(target, module)
    const code = ts.transpileModule(fs.readFileSync(target, "utf8"), {
      fileName: target,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
      },
    }).outputText
    const localRequire = (specifier: string) => {
      if (Object.hasOwn(mocks, specifier)) return mocks[specifier]
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return runtimeRequire(specifier)
      const base = specifier.startsWith("@/")
        ? path.resolve(root, specifier.slice(2))
        : path.resolve(path.dirname(target), specifier)
      const resolved = [base, base + ".ts", base + ".tsx", path.join(base, "index.ts")]
        .find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
      if (!resolved) throw new Error(`Unresolved module ${specifier} imported by ${target}`)
      return load(resolved)
    }
    new Function("require", "module", "exports", code)(localRequire, module, module.exports)
    return module.exports
  }
  return load(path.resolve(root, file))
}

export function createHookHost() {
  const slots: any[] = []
  const effects: Array<{ at: number; effect: () => any }> = []
  let cursor = 0
  const same = (a: any[], b: any[]) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
  const react = {
    useState(initial: any) {
      const at = cursor++
      if (!(at in slots)) slots[at] = { value: typeof initial === "function" ? initial() : initial }
      return [slots[at].value, (next: any) => { slots[at].value = typeof next === "function" ? next(slots[at].value) : next }]
    },
    useReducer(reducer: any, initial: any, init?: any) {
      const at = cursor++
      if (!(at in slots)) slots[at] = { value: init ? init(initial) : initial }
      return [slots[at].value, (action: any) => { slots[at].value = reducer(slots[at].value, action) }]
    },
    useRef(initial: any) {
      const at = cursor++
      if (!(at in slots)) slots[at] = { current: initial }
      return slots[at]
    },
    useMemo(factory: any, deps: any[]) {
      const at = cursor++
      if (!(at in slots) || !same(slots[at].deps, deps)) slots[at] = { deps, value: factory() }
      return slots[at].value
    },
    useCallback(callback: any, deps: any[]) { return react.useMemo(() => callback, deps) },
    useEffect(effect: () => any, deps?: any[]) {
      const at = cursor++
      if (!(at in slots) || !deps || !same(slots[at].deps ?? [], deps)) {
        const cleanup = slots[at]?.cleanup
        slots[at] = { deps, cleanup }
        effects.push({ at, effect })
      }
    },
    useLayoutEffect(effect: () => any, deps?: any[]) { return react.useEffect(effect, deps) },
    createContext(value: any) { return { value } },
    useContext(context: any) { return context.value },
  }
  return {
    react,
    render<T>(invoke: () => T): T {
      cursor = 0
      const result = invoke()
      // As React does: every cleanup of the render before runs ahead of the new effects.
      const due = effects.splice(0)
      for (const { at } of due) slots[at].cleanup?.()
      for (const { at, effect } of due) slots[at].cleanup = effect()
      return result
    },
    dispose() { for (const slot of slots) slot?.cleanup?.() },
  }
}

export function deferred<T = any>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((good, bad) => { resolve = good; reject = bad })
  return { promise, resolve, reject }
}
