import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'

// Run complete production modules; only localization and platform ports are synthetic.
export function voiceSourceFixture(globals: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  const cache = new Map<string, any>()
  const nativeRequire = createRequire(import.meta.url)
  function load(file: string): any {
    const absolute = path.resolve(file)
    const override = overrides[path.relative(process.cwd(), absolute).replaceAll('\\', '/')]
    if (override !== undefined) return override
    if (/codevalancheStudioLocalization\.ts$/.test(absolute)) {
      return { translateCodevalancheStudio: (key: string) => key }
    }
    if (cache.has(absolute)) return cache.get(absolute)
    const module = { exports: {} as any }
    cache.set(absolute, module.exports)
    const source = ts.transpileModule(fs.readFileSync(absolute, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      fileName: absolute,
    }).outputText
    const require = (specifier: string) => {
      if (!specifier.startsWith('.') && !specifier.startsWith('@/')) return nativeRequire(specifier)
      const target = specifier.startsWith('@/') ? path.resolve(specifier.slice(2)) : path.resolve(path.dirname(absolute), specifier)
      const resolved = [target, target + '.ts', target + '.tsx'].find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
      if (!resolved) throw new Error(`Unresolved production import ${specifier} from ${absolute}`)
      return load(resolved)
    }
    vm.runInNewContext(source, { module, exports: module.exports, require, Float32Array, Int16Array, Uint8Array,
      ArrayBuffer, DataView, TextEncoder, TextDecoder, AbortController, DOMException, Buffer, Promise, setTimeout, clearTimeout, console, ...globals }, { filename: absolute })
    return module.exports
  }
  return { load }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

export const microtasks = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
