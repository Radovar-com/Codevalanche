import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import * as esbuild from 'esbuild'
import nextConfig from '../../desktop/studio-static/next.config.mjs'

const root = path.resolve(import.meta.dirname, '../..')
const require = createRequire(import.meta.url)

/**
 * What a page of the desktop export loads before anyone clicks: every module
 * reached from these files by static imports, with the bytes each one keeps.
 * The rules the export adds for browser code are applied from its own config.
 */
export async function staticStudioModules(entries) {
  const webpack = nextConfig.webpack({ module: { rules: [] }, resolve: { alias: {} } }, { isServer: false })
  const rules = webpack.module.rules
  const result = await esbuild.build({
    absWorkingDir: root, entryPoints: entries.map(entry => path.join(root, 'desktop/studio-static/app', entry)),
    outdir: path.join(root, '.static-studio-modules'), write: false, metafile: true, bundle: true, splitting: true,
    format: 'esm', platform: 'browser', minify: true, jsx: 'automatic', logLevel: 'silent',
    tsconfig: path.join(root, 'desktop/studio-static/tsconfig.json'), alias: { '@': root },
    mainFields: ['browser', 'module', 'main'], define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}', global: 'globalThis' },
    loader: Object.fromEntries(['.css', '.woff2', '.woff', '.ttf', '.svg', '.png', '.webp', '.jpg', '.wasm', '.md'].map(type => [type, 'empty'])),
    plugins: [{ name: 'static-export', setup(build) {
      build.onResolve({ filter: /^zod$/ }, () => ({ path: webpack.resolve.alias['zod$'] }))
      build.onResolve({ filter: /^(node:|server-only$)/ }, args => ({ path: args.path, namespace: 'absent' }))
      build.onLoad({ filter: /.*/, namespace: 'absent' }, () => ({ contents: 'module.exports = {}' }))
      for (const rule of rules) build.onLoad({ filter: new RegExp(rule.test.source) }, async args =>
        ({ contents: require(rule.loader)(await readFile(args.path, 'utf8')), loader: 'js' }))
    } }],
  })
  const outputs = result.metafile.outputs
  const seen = new Set()
  const modules = new Map()
  const visit = name => {
    if (seen.has(name)) return
    seen.add(name)
    for (const [file, { bytesInOutput }] of Object.entries(outputs[name].inputs))
      if (bytesInOutput) modules.set(file, (modules.get(file) ?? 0) + bytesInOutput)
    for (const next of outputs[name].imports) if (next.kind === 'import-statement' && outputs[next.path]) visit(next.path)
  }
  // Lazy chunks are entry points here too; only the pages asked for count.
  const asked = new Set(entries.map(entry => path.posix.join('desktop/studio-static/app', entry)))
  for (const [name, output] of Object.entries(outputs)) if (asked.has(output.entryPoint)) visit(name)
  return modules
}
