import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

test('production updater trace excludes audit documents and offline chunk tooling', async () => {
  const trace = '.next/server/app/api/codevalanche-desktop/update/download/route.js.nft.json'
  const { files } = JSON.parse(await readFile(trace, 'utf8'))
  const resolved = files.map(file => path.relative(process.cwd(), path.resolve(path.dirname(trace), file)).replaceAll('\\', '/'))
  assert.deepEqual(resolved.filter(file => file.startsWith('audit/') || file === 'scripts/prepare-codevalanche-installer-files.mjs'), [])
})
