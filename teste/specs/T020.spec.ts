import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { test, expect } from '../fixtures/installed'

test('T020 lansarea independentă de director găsește datele reale ale probei', { tag: '@P2' }, async ({ app }) => {
  const checkout = path.resolve(import.meta.dirname, '../..')
  expect(path.resolve(process.cwd()).toLowerCase()).toBe(checkout.toLowerCase())
  const baseline = JSON.parse(await readFile(path.resolve('teste/date/baseline.json'), 'utf8'))
  expect(baseline.kind).toBe('codevalanche-playlist-fixture')
  expect(baseline.projects).toHaveLength(2)
  expect((await app.pulse()).testMode).toBe(true)
})
