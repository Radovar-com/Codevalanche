import { createRequire, builtinModules } from 'node:module'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, statfs } from 'node:fs/promises'
import { copyFileAtomicDurable, writeScratchFile } from '../desktop/bridge/durable-file-io.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readWebRemotePublicConfig, webRemoteHeaders } from './publicConfig.mjs'

const here = path.dirname(fileURLToPath(import.meta.url)), sourceRoot = path.resolve(here, '..')
const require = createRequire(import.meta.url), hash = value => createHash('sha256').update(value).digest('hex').slice(0, 16)
const natives = new Set(builtinModules.map(name => name.replace(/^node:/, '')))
const defaults = {
  'process.env.NODE_ENV': JSON.stringify('production'), 'typeof process': JSON.stringify('undefined'),
  'process.env.NEXT_PUBLIC_CODEVALANCHE_ACCOUNTS_ORIGIN': 'undefined', 'process.env.CODEVALANCHE_ACCOUNT_V2_ENABLED': JSON.stringify('0'),
  'process.env.NEXT_PUBLIC_CODEVALANCHE_PAIRING_ORIGIN': 'undefined', 'process.env.NEXT_PUBLIC_CODEVALANCHE_DESKTOP_VERSION': JSON.stringify(''),
  'process.env.NEXT_PUBLIC_CODEVALANCHE_DESKTOP_RELEASED': JSON.stringify(''),
}
class BrowserBoundaryPlugin {
  apply(compiler) {
    compiler.hooks.normalModuleFactory.tap('WebRemoteBoundary', factory => {
      factory.hooks.beforeResolve.tap('WebRemoteBoundary', data => {
        if (!data) return
        const request = data.request.replaceAll('\\', '/')
        const catalog = request.endsWith('.json') && path.resolve(data.context, data.request) === path.join(sourceRoot, 'desktop/bridge/browser/operations.json')
        if (request.startsWith('node:') || natives.has(request) || /\.(node|exe|dll)$/.test(request) || /(^|\/)\.env(?:\.|$)/.test(request)
          || /(?:^|\/)desktop\/(?:bridge|src-tauri|native)\//.test(request) && !catalog) throw Error(`browser_native_import_refused: ${request}`)
      })
      for (const kind of ['javascript/auto', 'javascript/esm', 'javascript/dynamic']) factory.hooks.parser.for(kind).tap('WebRemoteBoundary', parser => {
        for (const name of ['Buffer', 'process', 'global', '__dirname', '__filename']) parser.hooks.expression.for(name).tap('WebRemoteBoundary', () => { throw Error(`browser_node_global_refused: ${name}`) })
      })
    })
  }
}
class MinifyPlugin {
  constructor(webpack) { this.webpack = webpack }
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('WebRemoteMinify', compilation => {
      compilation.hooks.processAssets.tapPromise({ name: 'WebRemoteMinify', stage: this.webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE }, async assets => {
        for (const [name, asset] of Object.entries(assets)) if (name.endsWith('.js')) {
          const result = await require('next/dist/compiled/terser').minify(asset.source().toString(), { compress: true, mangle: true, format: { comments: /^!|@license|@copyright|@preserve/i } })
          if (!result.code) throw Error('web_remote_minify_empty')
          compilation.updateAsset(name, new this.webpack.sources.RawSource(result.code))
        }
      })
    })
  }
}
async function outputDirectory(output) {
  output = path.resolve(output)
  if (!output.startsWith(path.join(sourceRoot, '.dev-profile') + path.sep)) throw Error('web_remote_output_invalid')
  let ancestor = output
  for (;;) {
    try { if (await realpath(ancestor) !== ancestor) throw Error('web_remote_output_invalid'); break } catch (error) {
      if (error.code !== 'ENOENT') throw error
      ancestor = path.dirname(ancestor)
    }
  }
  const disk = await statfs(sourceRoot)
  if (disk.bavail * disk.bsize < 15 * 1024 ** 3) throw Error('web_remote_disk_minimum_15gib')
  await mkdir(output, { recursive: true })
  if ((await readdir(output)).length) throw Error('web_remote_output_must_be_empty')
  return output
}
export async function buildWebRemote({ entry = path.join(here, 'browserEntry.tsx'), output = path.join(sourceRoot, '.dev-profile/web-remote-dist'), config = null } = {}) {
  const publicConfig = readWebRemotePublicConfig(config)
  output = await outputDirectory(output); entry = await realpath(entry)
  if (!entry.startsWith(sourceRoot + path.sep) || entry.startsWith(output + path.sep)) throw Error('web_remote_entry_invalid')
  const deps = path.join(sourceRoot, 'node_modules'), oldTools = path.join(sourceRoot, 'scripts/browser-remote')
  const bundled = require('next/dist/compiled/webpack/webpack.js'), webpack = bundled.webpack
  const aliases = { '@': sourceRoot, 'next/navigation$': path.join(sourceRoot, 'lib/browser-remote/browserRemoteNextNavigation.tsx'), 'next/link$': path.join(sourceRoot, 'lib/browser-remote/BrowserRemoteLink.tsx'), 'next/image$': path.join(sourceRoot, 'lib/browser-remote/BrowserRemoteImage.tsx') }
  // The games are a desktop feature: the phone page shows a game as its text and builds none of the game code.
  const desktopOnly = {
    CodevalancheArcadeGate: new URL('../lib/browser-remote/BrowserRemoteArcadeGate.tsx', import.meta.url),
    CodevalancheArcadeMessage: new URL('../lib/browser-remote/BrowserRemoteArcadeMessage.tsx', import.meta.url),
    'codevalancheStudioSectionCode.ts': new URL('../lib/browser-remote/browserRemoteSectionCode.ts', import.meta.url),
  }
  const withoutGames = Object.entries(desktopOnly).map(([name, file]) => new webpack.NormalModuleReplacementPlugin(new RegExp(`/${name}$`), fileURLToPath(file)))
  const compiler = webpack({
    mode: 'production', target: ['web', 'es2022'], context: sourceRoot, entry, cache: false, devtool: false, node: false,
    output: { path: output, filename: 'assets/web-remote.[contenthash:16].js', chunkFilename: 'assets/chunk.[contenthash:16].js', publicPath: '/', clean: false },
    resolve: { extensions: ['.tsx', '.ts', '.mts', '.mjs', '.js', '.json'], modules: ['node_modules'], alias: aliases, conditionNames: ['browser', 'import', 'module', 'default'] },
    module: { rules: [
      { test: /\.(tsx?|mts)$/, exclude: /node_modules/, use: [{ loader: path.join(oldTools, 'typescript-loader.cjs'), options: { typescriptPath: path.join(deps, 'typescript/lib/typescript.js') } }] },
      { test: /\.css$/, use: [{ loader: path.join(oldTools, 'css-asset-loader.cjs'), options: { canonicalCssPath: path.join(sourceRoot, 'app/globals.css'), canonicalCssCompiled: true } }] },
    ] },
    plugins: [new webpack.DefinePlugin(defaults), new BrowserBoundaryPlugin(), ...withoutGames], optimization: { minimize: true, minimizer: [new MinifyPlugin(webpack)] }, performance: { hints: false },
  })
  let stats
  try { stats = await new Promise((resolve, reject) => compiler.run((error, result) => error ? reject(error) : resolve(result))) }
  finally { await new Promise((resolve, reject) => compiler.close(error => error ? reject(error) : resolve())) }
  if (stats.hasErrors()) throw Error(stats.toString({ all: false, errors: true, errorDetails: true }))
  const report = stats.toJson({ all: false, assets: true, warnings: true })
  if (report.warnings?.length) throw Error('web_remote_build_warnings_refused')
  const script = report.assets.find(asset => /^assets\/web-remote\..+\.js$/.test(asset.name))?.name
  if (!script) throw Error('web_remote_entry_asset_missing')
  const cssSource = path.join(sourceRoot, 'app/globals.css')
  const tailwind = path.join(deps, 'tailwindcss/index.css').replaceAll('\\', '/')
  const sources = ['components', 'app/_components', 'app/studio', 'web-remote'].map(relative => `@source "${path.join(sourceRoot, relative).replaceAll('\\', '/')}";`).join('\n')
  const source = (await readFile(cssSource, 'utf8')).replace('@import "tailwindcss" source(none);', `@import "${tailwind}" source(none);`) + '\n' + sources
  const compiled = await require('postcss')([require('@tailwindcss/postcss')({ base: sourceRoot, optimize: true })]).process(source, { from: cssSource, map: false })
  const css = `assets/shared.${hash(compiled.css)}.css`
  await writeScratchFile(path.join(output, css), compiled.css)
  const styles = [css, ...report.assets.filter(asset => asset.name.endsWith('.css')).map(asset => asset.name).sort()]
  const html = (await readFile(path.join(here, 'index.html'), 'utf8')).replace('<!--WEB_REMOTE_STYLES-->', styles.map(name => `<link rel="stylesheet" href="/${name}">`).join('\n  ')).replace('<!--WEB_REMOTE_SCRIPT-->', `<script defer src="/${script}"></script>`)
  await writeScratchFile(path.join(output, 'index.html'), html)
  await writeScratchFile(path.join(output, 'config.json'), JSON.stringify(publicConfig, null, 2) + '\n')
  await writeScratchFile(path.join(output, 'web-remote-config.json'), JSON.stringify(publicConfig, null, 2) + '\n')
  for (const name of await readdir(path.join(sourceRoot, 'public'))) if (/^codevalanche-[a-z0-9-]+\.(svg|png)$/.test(name)) {
    const filename = path.join(sourceRoot, 'public', name)
    if (!(await lstat(filename)).isFile()) throw Error('web_remote_public_asset_invalid')
    await copyFileAtomicDurable(filename, path.join(output, name))
  }
  await mkdir(path.join(output, 'app-icons'), { recursive: true })
  await copyFileAtomicDurable(path.join(sourceRoot, 'public/app-icons/codevalanche-app-icon-default.svg'), path.join(output, 'app-icons/codevalanche-app-icon-default.svg'))
  const headers = Object.entries(webRemoteHeaders(publicConfig)).map(([name, value]) => `  ${name}: ${value}`).join('\n')
  await writeScratchFile(path.join(output, '_headers'), `/*\n${headers}\n`)
  await writeScratchFile(path.join(output, '_redirects'), '/oauth/callback /index.html 200\n')
  return { output, setupRequired: publicConfig.setupRequired, files: [...report.assets.map(asset => asset.name), css, 'index.html', 'config.json', 'web-remote-config.json', '_headers', '_redirects'] }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2), option = name => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1] }
    if (args.length % 2 || args.some((value, index) => index % 2 === 0 && !['--output', '--config'].includes(value))) throw Error('web_remote_arguments_invalid')
    let config = null
    if (option('--config')) { const bytes = await readFile(option('--config')); if (bytes.byteLength > 8192) throw Error('web_remote_public_config_invalid'); config = JSON.parse(bytes.toString('utf8')) }
    const result = await buildWebRemote({ output: option('--output'), config })
    process.stdout.write(JSON.stringify({ output: result.output, files: result.files.length, setupRequired: result.setupRequired }) + '\n')
  } catch (error) { process.stderr.write(`Web remote build failed: ${error.message === 'web_remote_public_config_invalid' ? error.message : 'check entry, output and browser imports'}\n`); process.exitCode = 1 }
}
