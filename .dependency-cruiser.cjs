// Every rule stops (Maintainer approved the 36-parameter plan, 28 Nov 2026: the architecture check blocks).
// What exists today is frozen in scripts/architecture/exceptions.json, which can only shrink; see check.mjs.
const { resolve } = require('node:path')
const { name: packageName, exports: packageExports } = require('./package.json')
const localExports = Object.entries(packageExports ?? {})
  .filter(([entry, target]) => entry.startsWith('./') && !entry.includes('*') && typeof target === 'string' && target.startsWith('./'))
  .map(([entry, target]) => ({ name: packageName + entry.slice(1), alias: resolve(__dirname, target), onlyModule: true }))
const zones = ['local-models', 'limits', 'voice', 'updates', 'plugins', 'automations', 'git', 'settings', 'localization', 'chat', 'agents']
module.exports = {
  forbidden: [
    { name: 'runtime-cycle', severity: 'error', comment: 'Ciclu de execuție; extrageți contractul comun sub ambele module.', from: {}, to: { circular: true, preCompilationOnly: false } },
    { name: 'ui-to-node', severity: 'error', comment: 'Interfața importă Node; folosiți clientul API și portul browser.', from: { path: '^(app/studio|components)/' }, to: { dependencyTypes: ['core'], path: '^(node:)?(fs|child_process|net|tls|http|https|os|worker_threads)(/|$)' } },
    { name: 'base-to-product', severity: 'error', comment: 'Baza importă produs; mutați contractul comun în stratul de bază.', from: { path: '^lib/(core|contracts|generated)/' }, to: { path: '^(app|components|lib/(desktop|agent|ai|codevalanche))/' } },
    { name: 'server-to-ui', severity: 'error', comment: 'Serverul importă interfață; extrageți datele sau contractul într-un modul fără React.', from: { path: '^(app/api|lib)/', pathNot: '^lib/(ui|client-runtime)/' }, to: { path: '^(app/.*/_components|components)/' } },
    ...zones.map(zone => ({ name: `public-entry-${zone}`, severity: 'error', comment: 'Import intern din altă zonă; folosiți index.ts al portului browser sau server.', from: { pathNot: `^lib/desktop/${zone}/` }, to: { path: `^lib/desktop/${zone}/`, pathNot: `^lib/desktop/${zone}/(?:server/)?index\\.ts$` } })),
    {
      name: 'public-entry-diagnostics',
      severity: 'error',
      comment: 'Folosiți intrarea unică pentru redactarea datelor de diagnostic.',
      from: { pathNot: '^lib/desktop/diagnostics/' },
      to: { path: '^lib/desktop/diagnostics/', pathNot: '^lib/desktop/diagnostics/index\\.ts$' },
    },
  ],
  options: { doNotFollow: { path: 'node_modules' }, tsConfig: { fileName: 'tsconfig.json' }, tsPreCompilationDeps: 'specify', enhancedResolveOptions: { alias: localExports }, exclude: { path: '(^|/)(node_modules|target|scratchpad|\\.next|dist[^/]*)/' } },
}
