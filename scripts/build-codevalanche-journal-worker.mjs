import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildCodevalancheCachedFile } from './codevalanche-desktop-build-cache.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const output = path.resolve(process.argv[2] || path.join(repo, 'scratchpad/agent-journal-worker/worker.cjs'))
const result = await buildCodevalancheCachedFile({
  repoRoot: repo,
  cacheName: 'journal-worker',
  fileName: 'worker.cjs',
  inputs: [
    'lib',
    'scripts/build-codevalanche-journal-worker.mjs',
    'scripts/codevalanche-worker-typescript-loader.cjs',
    'scripts/codevalanche-desktop-build-cache.mjs',
    'scripts/codevalanche-desktop-build-copy.mjs',
    'package.json',
    'package-lock.json',
    'node_modules/.package-lock.json',
  ],
  output,
  build: async stagedOutput => {
    const require = createRequire(import.meta.url)
    const { webpack } = require('next/dist/compiled/webpack/webpack.js')
    const compiler = webpack({
      mode: 'production', target: 'node', context: repo,
      entry: fileURLToPath(new URL('../lib/desktop/codevalancheDesktopJournalWorker.ts', import.meta.url)),
      output: { path: path.dirname(stagedOutput), filename: path.basename(stagedOutput) },
      module: { rules: [{ test: /\.[mc]?tsx?$/, exclude: /node_modules/, use: [path.join(repo, 'scripts/codevalanche-worker-typescript-loader.cjs')] }], parser: { javascript: { createRequire: false } } },
      resolve: { extensions: ['.ts', '.mts', '.tsx', '.js', '.json'], alias: { '@': repo } },
      optimization: { minimize: false }, node: { __dirname: false, __filename: false },
    })
    await new Promise((resolve, reject) => compiler.run((error, stats) => {
      compiler.close(closeError => {
        if (error || closeError) return reject(error || closeError)
        if (stats.hasErrors() || stats.hasWarnings()) return reject(new Error(stats.toString({ all: false, errors: true, warnings: true })))
        resolve()
      })
    }))
  },
})
console.log(`[journal-worker] ${result.cacheHit ? 'cache hit' : 'built'} ${output}`)
