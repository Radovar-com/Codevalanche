/**
 * Measures the JavaScript the shipped Studio receives at start and holds it to
 * tests/bundle/studio-budget.json. Build the screens first:
 *
 *   npm run build:astra129:static -- --no-stage
 *   node scripts/run-studio-bundle-benchmark.mjs [export directory] [report file]
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { checkStudioBundle, studioBundleSummary } from './check-studio-bundle.mjs'
import { measureStudioBundle } from './measure-studio-bundle.mjs'
import { serveStudioBundle, studioBundleRoute } from './serve-studio-bundle-benchmark.mjs'

const [root = 'desktop/studio-static/out', file = 'scratchpad/studio-bundle/production.json'] = process.argv.slice(2)
const output = path.resolve(file)
await fs.mkdir(path.dirname(output), { recursive: true })
const budget = JSON.parse(await fs.readFile(new URL('../tests/bundle/studio-budget.json', import.meta.url), 'utf8'))
const server = await serveStudioBundle(path.resolve(root))
try {
  const report = await measureStudioBundle({ origin: server.origin, route: studioBundleRoute, screenshot: `${output}.png` })
  await fs.writeFile(output, `${JSON.stringify({ ...report, unanswered: [...server.unanswered].sort() }, null, 2)}\n`)
  checkStudioBundle(report, budget)
  console.log(studioBundleSummary(report, budget))
} finally {
  await server.close()
}
