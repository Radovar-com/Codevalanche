import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import ts from 'typescript'
import postcss from 'postcss'
import tailwind from '@tailwindcss/postcss'
import { studioBundleRequire } from '../_helpers/studioBundleRequire.mts'

const resolver = createRequire(import.meta.url)
export async function publishBrowserAssets() {
  const modules: string[] = []
  const ids = new Map<string, number>()
  async function add(file: string): Promise<number> {
    if (ids.has(file)) return ids.get(file)!
    const id = modules.length; ids.set(file, id); modules.push('')
    let source = await fs.readFile(file, 'utf8')
    if (/\.tsx?$/.test(file)) source = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
    const replacements = new Map<string, number>()
    for (const match of source.matchAll(/require\(["']([^"']+)["']\)/g)) {
      const spec = match[1]
      if (spec.includes('codevalancheStudioLocalization')) {
        replacements.set(spec, -1)
        continue
      }
      let target: string
      if (spec.startsWith('@/') || spec.startsWith('.')) {
        const base = spec.startsWith('@/') ? path.resolve(spec.slice(2)) : path.resolve(path.dirname(file), spec)
        target = ''
        for (const candidate of [base, base+'.ts', base+'.tsx', base+'.js', path.join(base, 'index.js')]) {
          if ((await fs.stat(candidate).catch(() => null))?.isFile()) { target = candidate; break }
        }
        if (!target) throw new Error(`Cannot resolve ${spec}`)
      } else target = createRequire(file).resolve(spec)
      replacements.set(spec, await add(target))
    }
    source = source.replace(/require\(["']([^"']+)["']\)/g, (_, spec) => `require(${replacements.get(spec)})`)
    modules[id] = source
    return id
  }
  const view = await add(path.resolve('app/studio/_components/CodevalancheStudioPublish.tsx'))
  const react = await add(resolver.resolve('react'))
  const dom = await add(resolver.resolve('react-dom/client'))
  const bundles: Record<string, object> = {}
  for (const locale of ['en', 'ro', 'ar']) {
    const source = await fs.readFile(`lib/localization/bundles/${locale}Studio.ts`, 'utf8')
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    const mod = { exports: {} as Record<string, object> }
    new Function('exports', 'require', compiled)(mod.exports, studioBundleRequire)
    bundles[locale] = Object.values(mod.exports)[0]
  }
  const script = `const process={env:{NODE_ENV:'development'}}; const modules=${JSON.stringify(modules)}; const cache={}; const bundles=${JSON.stringify(bundles)};
  function require(id){if(id===-1)return {useCodevalancheStudioLocalization:()=>({t:(key,values={})=>Object.entries(values).reduce((s,[k,v])=>s.replaceAll('{'+k+'}',String(v)),bundles[window.locale||'en'][key]||key)})}; if(cache[id])return cache[id].exports; const m=cache[id]={exports:{}};new Function('require','module','exports',modules[id])(require,m,m.exports);return m.exports;}
  const React=require(${react}); const root=require(${dom}).createRoot(document.getElementById('root')); window.mount=(workspaceId='workspace-one')=>root.render(React.createElement(require(${view}).CodevalancheStudioPublish,{workspaceId})); window.mount();`
  const input = await fs.readFile('app/globals.css', 'utf8')
  const css = (await postcss([tailwind()]).process(input, { from: path.resolve('app/globals.css') })).css
  return { script, css }
}
