import { createRequire, builtinModules } from 'node:module';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir, stat, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBrowserRemoteConfig, browserRemoteHeaders } from '../../lib/browser-remote/browserRemoteConfig.mjs';
import { stageBrowserRemotePublicAssets } from './public-assets.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// URL references are source-graph edges, not runtime imports of client TSX.
const standaloneSourceUrls = {
  entry: new URL('../../app/browser-remote/browserEntry.tsx', import.meta.url),
  navigationAlias: new URL('../../lib/browser-remote/browserRemoteNextNavigation.tsx', import.meta.url),
  linkAlias: new URL('../../lib/browser-remote/BrowserRemoteLink.tsx', import.meta.url),
  imageAlias: new URL('../../lib/browser-remote/BrowserRemoteImage.tsx', import.meta.url),
};
export function resolveBrowserRemoteBuildSources({sourceRoot = path.resolve(here, '../..'), entry, navigationAlias, linkAlias, imageAlias} = {}) {
  sourceRoot = path.resolve(sourceRoot);
  const defaultSource = name => path.join(sourceRoot, path.relative(path.resolve(here, '../..'), fileURLToPath(standaloneSourceUrls[name])));
  return {
    sourceRoot,
    entry: path.resolve(entry ?? defaultSource('entry')),
    navigationAlias: path.resolve(navigationAlias ?? defaultSource('navigationAlias')),
    linkAlias: path.resolve(linkAlias ?? defaultSource('linkAlias')),
    imageAlias: path.resolve(imageAlias ?? defaultSource('imageAlias')),
  };
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const nativeNames = new Set(builtinModules.map(name => name.replace(/^node:/, '')));
// Root-authorized unconfigured app defaults. Never read owner environment here.
const publicCompileDefaults = {
  'process.env.NEXT_PUBLIC_CODEVALANCHE_ACCOUNTS_ORIGIN': 'undefined',
  'process.env.CODEVALANCHE_ACCOUNT_V2_ENABLED': JSON.stringify('0'),
  'process.env.NEXT_PUBLIC_CODEVALANCHE_PAIRING_ORIGIN': 'undefined',
  'process.env.NEXT_PUBLIC_CODEVALANCHE_DESKTOP_VERSION': JSON.stringify(''),
  'process.env.NEXT_PUBLIC_CODEVALANCHE_DESKTOP_RELEASED': JSON.stringify(''),
};
class BrowserBoundaryPlugin {
  constructor(sourceRoot) { this.catalog = path.join(sourceRoot, 'desktop/bridge/browser/operations.json'); }
  apply(compiler) {
    compiler.hooks.normalModuleFactory.tap('BrowserBoundary', factory => {
      factory.hooks.beforeResolve.tap('BrowserBoundary', data => {
        if (!data) return;
        const bridgePath = /(?:^|\/)desktop\/(?:bridge|src-tauri|native)\//.test(data.request);
        const catalog = data.request.endsWith('.json') && path.resolve(data.context, data.request) === this.catalog;
        if (data.request.startsWith('node:') || nativeNames.has(data.request) || /\.(node|exe|dll)$/.test(data.request) || bridgePath && !catalog) throw new Error(`browser_native_import_refused: ${data.request}`);
      });
      for (const kind of ['javascript/auto', 'javascript/esm', 'javascript/dynamic']) {
        factory.hooks.parser.for(kind).tap('BrowserBoundary', parser => {
          for (const name of ['Buffer', 'process', 'global', '__dirname', '__filename']) parser.hooks.expression.for(name).tap('BrowserBoundary', () => { throw new Error(`browser_node_global_refused: ${name}`); });
        });
      }
    });
  }
}
class BrowserMinifyPlugin {
  constructor(terser, webpack) { this.terser = terser; this.webpack = webpack; }
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('BrowserMinify', compilation => {
      compilation.hooks.processAssets.tapPromise({ name: 'BrowserMinify', stage: this.webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE }, async assets => {
        for (const [name, asset] of Object.entries(assets)) {
          if (!name.endsWith('.js')) continue;
          const result = await this.terser.minify(asset.source().toString(), { compress: true, mangle: true, format: { comments: /^!|@license|@copyright|@preserve/i } });
          if (!result.code) throw new Error('browser_minify_empty');
          compilation.updateAsset(name, new this.webpack.sources.RawSource(result.code));
        }
      });
    });
  }
}
function onD(value, label) {
  const resolved = path.resolve(value);
  if (!/^D:[\\/]/i.test(resolved)) throw new Error(`${label}_must_be_on_D`);
  return resolved;
}
async function writableOutputOnD(value) {
  const resolved = onD(value, 'output');
  let ancestor = resolved;
  for (;;) {
    try {
      onD(await realpath(ancestor), 'resolved_output');
      return resolved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
}
function escaped(value) { return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
async function filesUnder(root, prefix = '') {
  const result = [];
  for (const item of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    const relative = path.posix.join(prefix, item.name);
    if (item.isSymbolicLink()) throw new Error('artifact_symlink_refused');
    if (item.isDirectory()) result.push(...await filesUnder(root, relative));
    else result.push({ path: relative, bytes: (await stat(path.join(root, relative))).size, sha256: sha256(await readFile(path.join(root, relative))) });
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}
export async function buildBrowserRemote({ entry, output, deps, sourceRoot = path.resolve(here, '../..'), navigationAlias, linkAlias, imageAlias, dynamicAlias, config = null, compileCss = true }) {
  sourceRoot = await realpath(sourceRoot);
  entry = await realpath(entry);
  output = await writableOutputOnD(output);
  deps = await realpath(deps);
  if (output === sourceRoot || sourceRoot.startsWith(output + path.sep) || output.startsWith(sourceRoot + path.sep) || output.startsWith(deps + path.sep)) throw new Error('output_source_overlap_refused');
  const publicConfig = readBrowserRemoteConfig(config);
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).length) throw new Error('output_must_be_empty_use_new_directory');
  const requireDeps = createRequire(path.join(deps, '__browser_build__.cjs'));
  const bundled = requireDeps(path.join(deps, 'next/dist/compiled/webpack/webpack.js'));
  const webpack = bundled.webpack;
  const aliases = { '@': sourceRoot };
  if (navigationAlias) aliases['next/navigation$'] = path.resolve(navigationAlias);
  if (linkAlias) aliases['next/link$'] = path.resolve(linkAlias);
  if (imageAlias) aliases['next/image$'] = path.resolve(imageAlias);
  if (dynamicAlias) aliases['next/dynamic$'] = path.resolve(dynamicAlias);
  const compiler = webpack({
    mode: 'production', target: ['web', 'es2022'], context: sourceRoot, entry, cache: false, devtool: false, node: false,
    output: { path: output, filename: 'assets/studio.[contenthash:16].js', chunkFilename: 'assets/chunk.[contenthash:16].js', publicPath: '/', clean: false },
    resolve: { extensions: ['.tsx', '.ts', '.mts', '.mjs', '.js', '.json'], modules: [deps], alias: aliases, conditionNames: ['browser', 'import', 'module', 'default'] },
    module: { rules: [
      { test: /\.(tsx?|mts)$/, exclude: /node_modules/, use: [{ loader: path.join(here, 'typescript-loader.cjs'), options: { typescriptPath: path.join(deps, 'typescript/lib/typescript.js') } }] },
      { test: /\.css$/, use: [{ loader: path.join(here, 'css-asset-loader.cjs'), options: { canonicalCssPath: path.join(sourceRoot, 'app/globals.css'), canonicalCssCompiled: compileCss } }] },
    ] },
    plugins: [new webpack.DefinePlugin({ 'process.env.NODE_ENV': JSON.stringify('production'), 'typeof process': JSON.stringify('undefined'), ...publicCompileDefaults }), new BrowserBoundaryPlugin(sourceRoot)],
    optimization: { minimize: true, minimizer: [new BrowserMinifyPlugin(requireDeps(path.join(deps, 'next/dist/compiled/terser')), webpack)] }, performance: { hints: false },
  });
  let stats;
  try {
    stats = await new Promise((resolve, reject) => compiler.run((error, result) => error ? reject(error) : resolve(result)));
  } finally { await new Promise((resolve, reject) => compiler.close(error => error ? reject(error) : resolve())); }
  if (stats.hasErrors()) throw new Error(stats.toString({ all: false, errors: true, errorDetails: true }));
  const report = stats.toJson({ all: false, assets: true, modules: true, nestedModules: true, warnings: true });
  if (report.warnings?.length) throw new Error('browser_build_warnings_refused: ' + report.warnings.map(w => w.message).join('\n'));
  const script = report.assets.find(asset => /^assets\/studio\./.test(asset.name))?.name;
  if (!script) throw new Error('browser_entry_asset_missing');
  let cssFile;
  const sources = [{ path: path.relative(sourceRoot, entry).replaceAll('\\', '/'), sha256: sha256(await readFile(entry)) }];
  if (compileCss) {
    const cssSource = path.join(sourceRoot, 'app/globals.css');
    const source = await readFile(cssSource, 'utf8');
    const resolvedSource = source.replace('@import "tailwindcss" source(none);', `@import "${path.join(deps, 'tailwindcss/index.css').replaceAll('\\', '/')}" source(none);`);
    const postcss = requireDeps('postcss');
    const tailwind = requireDeps('@tailwindcss/postcss');
    const css = await postcss([tailwind({ base: sourceRoot, optimize: true })]).process(resolvedSource, { from: cssSource, map: false });
    cssFile = `assets/studio.${sha256(css.css).slice(0, 16)}.css`;
    await writeFile(path.join(output, cssFile), css.css);
    for (const relative of ['app/globals.css', 'app/motion.css', 'app/studio-presentation.css', 'app/_fonts/codevalancheFont.ts']) sources.push({ path: relative, sha256: sha256(await readFile(path.join(sourceRoot, relative))) });
  }
  sources.push(...await stageBrowserRemotePublicAssets({sourceRoot,output}));
  const cssFiles = [...(cssFile ? [cssFile] : []), ...report.assets.filter(asset => asset.name.endsWith('.css')).map(asset => asset.name).sort()];
  await writeFile(path.join(output, 'index.html'), `<!doctype html><html lang="en" data-brand="codevalanche" class="font-codevalanche-system"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codevalanche Studio</title><link rel="icon" href="/codevalanche-favicon.svg">${cssFiles.map(filename => `<link rel="stylesheet" href="/${escaped(filename)}">`).join('')}</head><body class="antialiased"><div id="root"></div><script defer src="/${escaped(script)}"></script></body></html>`);
  const { version, relayBaseUrl, allowedViewerOrigins } = publicConfig;
  await writeFile(path.join(output, 'browser-remote-config.json'), JSON.stringify({ version, relayBaseUrl, allowedViewerOrigins }, null, 2));
  const securityHeaders = Object.entries(browserRemoteHeaders(publicConfig, '/')).filter(([name]) => name !== 'Cache-Control').map(([name, value]) => `  ${name}: ${value}`).join('\n');
  const noCacheRoutes = ['/', '/index.html', '/404.html', '/studio', '/studio/*', '/browser-remote', '/browser-remote/*', '/browser-remote-config.json'];
  await writeFile(path.join(output, '_headers'), `/*\n${securityHeaders}\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n${noCacheRoutes.map(route => `${route}\n  Cache-Control: no-store`).join('\n')}\n`);
  await writeFile(path.join(output, '_redirects'), '/studio /index.html 200\n/studio/* /index.html 200\n/browser-remote /index.html 200\n/browser-remote/* /index.html 200\n');
  await writeFile(path.join(output, '404.html'), '<!doctype html><html lang="en"><meta charset="utf-8"><title>Not found</title><p>Not found.</p></html>');
  const packageRoots = new Set();
  if (compileCss) packageRoots.add(path.join(deps, 'tailwindcss'));
  const moduleSources = [];
  const visitModule = async module => {
    for (const nested of module.modules ?? []) await visitModule(nested);
    const resource = module.nameForCondition;
    if (!resource) return;
    if (resource.startsWith(deps + path.sep)) {
      const parts = path.relative(deps, resource).split(path.sep);
      packageRoots.add(path.join(deps, ...(parts[0].startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1))));
    } else if (resource.startsWith(sourceRoot + path.sep)) moduleSources.push({ path: path.relative(sourceRoot, resource).replaceAll('\\', '/'), sha256: sha256(await readFile(resource)) });
  };
  for (const module of report.modules ?? []) await visitModule(module);
  const licenses = [];
  for (const packageRoot of [...packageRoots].sort()) {
    const pkg = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    let text = `${pkg.name}@${pkg.version} (${pkg.license ?? 'see license text'})`;
    for (const name of await readdir(packageRoot)) if (/^(licen[sc]e|copying|notice)(\.|$)/i.test(name) && (await stat(path.join(packageRoot, name))).isFile()) text += '\n' + await readFile(path.join(packageRoot, name), 'utf8');
    licenses.push(text);
  }
  await writeFile(path.join(output, 'THIRD-PARTY-NOTICES.txt'), licenses.join('\n\n--------------------\n\n'));
  let sourceCommit = null, sourceDirty = null;
  try {
    sourceCommit = execFileSync('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
    sourceDirty = !!execFileSync('git', ['-C', sourceRoot, 'status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8', windowsHide: true }).trim();
  } catch { /* Synthetic fixtures have no repository. */ }
  const toolingFiles = [];
  for (const filename of ['build.mjs', 'typescript-loader.cjs', 'css-asset-loader.cjs', 'public-assets.mjs', '../../lib/browser-remote/browserRemoteConfig.mjs']) toolingFiles.push({ path: path.resolve(here, filename), sha256: sha256(await readFile(path.resolve(here, filename))) });
  const aliasFiles = [];
  for (const [request, filename] of Object.entries(aliases)) if (request !== '@') aliasFiles.push({ request, path: filename, sha256: sha256(await readFile(filename)) });
  const manifest = { kind: 'browser-remote-static', builtUtc: new Date().toISOString(), entry, sourceRoot, sourceCommit, sourceDirty, setupRequired: publicConfig.setupRequired, toolingFiles, aliasFiles, publicCompileDefaults, toolchain: { node: process.version, webpack: webpack.version, next: JSON.parse(await readFile(path.join(deps, 'next/package.json'))).version, typescript: requireDeps(path.join(deps, 'typescript')).version, tailwind: compileCss ? requireDeps('tailwindcss/package.json').version : null }, deps, sourceFiles: [...new Map([...sources, ...moduleSources].map(source => [source.path, source])).values()].sort((a, b) => a.path.localeCompare(b.path)), files: await filesUnder(output), limitations: ['Local static artifact only; no public deploy/provider/physical device trial.', 'Entry must mount canonical Studio; packaging does not supply UI, crypto or gateway.', 'Compilation transpiles TSX; product typecheck is a separate affected check.', 'No-cache config does not contain pairing credentials. CSP allows only the configured relay origin.'] };
  await writeFile(`${output}.manifest.json`, JSON.stringify(manifest, null, 2));
  return manifest;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
  const output = option('--output'), deps = option('--deps');
  if (!output || !deps) throw new Error('--output and --deps are required');
  const sources = resolveBrowserRemoteBuildSources({sourceRoot: option('--source-root'), entry: option('--entry'), navigationAlias: option('--navigation-alias'), linkAlias: option('--link-alias'), imageAlias: option('--image-alias')});
  const configFile = option('--config');
  const manifest = await buildBrowserRemote({ ...sources, output, deps, dynamicAlias: option('--dynamic-alias'), config: configFile ? JSON.parse(await readFile(configFile, 'utf8')) : null });
  process.stdout.write(JSON.stringify({ output, files: manifest.files.length, sourceCommit: manifest.sourceCommit, setupRequired: manifest.setupRequired }) + '\n');
}
