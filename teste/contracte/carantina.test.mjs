import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parsePlaylist, summarizeResults } from '../lib/playlist.mjs'

const lib = new URL('../lib/carantina.mjs', import.meta.url)
const registry = new URL('../CARANTINA.json', import.meta.url)
const playlist = '| T001 | P1 | Deschide proiectul. | Proiectul este vizibil. |\n'
const now = Date.parse('2026-11-07T12:00:00Z')
const sample = {
  id: 'T001',
  startedAt: '2026-11-07T11:30:00Z',
  expiresAt: '2026-11-08T11:30:00Z',
  reason: 'Aceeași probă oscilează la aceeași revizie.',
  evidence: { passed: 'rapoarte/run-1/rezultat.json#T001', failed: 'rapoarte/run-2/rezultat.json#T001' },
}
const json = (...entries) => JSON.stringify({ schemaVersion: 1, entries })
const load = () => {
  assert.ok(existsSync(lib), 'Modulul validatorului de carantină trebuie să existe.')
  return import(lib.href)
}

test('registrul real este valid pentru Playlist', async () => {
  const { verificaCarantina } = await load()
  const rows = verificaCarantina(readFileSync(registry, 'utf8'), readFileSync(new URL('../PLAYLIST.md', import.meta.url), 'utf8'))
  assert.ok(rows instanceof Map)
})

test('acceptă exact 24 h și livrează metadate fără efect asupra verdictului sau selecției', async () => {
  const { verificaCarantina } = await load()
  const metadata = verificaCarantina(json(sample), playlist, { now })
  assert.deepEqual([...metadata], [[sample.id, sample]])
  const rows = parsePlaylist(playlist)
  for (const [status, exitCode] of [['passed', 0], ['failed', 1]]) {
    const result = summarizeResults(rows, [{ id: sample.id, status, quarantine: metadata.get(sample.id) }], 'P1')
    assert.equal(result.total, 1)
    assert.equal(result.tests[0].status, status)
    assert.equal(result.exitCode, exitCode)
    assert.deepEqual(result.tests[0].quarantine, sample)
  }
  assert.equal(summarizeResults(rows, [], 'P1').tests[0].status, 'missing')
})

test('Rapid refuză codurile duplicate sau absente și expirarea la pragul exact', async () => {
  const { verificaCarantina } = await load()
  assert.throws(() => verificaCarantina(json(sample, sample), playlist, { now }), /T001.*duplicat/i)
  assert.throws(() => verificaCarantina(json({ ...sample, id: 'T999' }), playlist, { now }), /T999.*PLAYLIST/)
  const expiresAt = Date.parse(sample.expiresAt)
  assert.equal(verificaCarantina(json(sample), playlist, { now: expiresAt - 1 }).size, 1)
  assert.throws(() => verificaCarantina(json(sample), playlist, { now: expiresAt }), /T001.*expirat/i)
  assert.throws(() => verificaCarantina(json(sample), playlist, { now: expiresAt + 1 }), /T001.*expirat/i)
  assert.throws(() => verificaCarantina(json(sample), playlist, { now: now - 3_600_000 }), /T001.*viitor/i)
  assert.throws(() => verificaCarantina(json(sample), playlist, { now: NaN }), /ceas/i)
})

test('parserul respinge formele necanonice, orele imposibile și ferestrele peste 24 h', async () => {
  const { parseCarantina } = await load()
  for (const invalid of [
    '{', 'null', '[]', '{"entries":[]}', '{"schemaVersion":"1","entries":[]}',
    '{"schemaVersion":1,"entries":{}}', '{"schemaVersion":1,"entries":[],"skip":true}',
    '{"schemaVersion":1,"entries":[null],"entries":[]}',
    '{"schemaVersion":1,"entries":[null],"en\\u0074ries":[]}',
    json(null), json({ ...sample, verdict: 'passed' }), json({ ...sample, id: 'T000' }),
    json({ ...sample, startedAt: '2026-02-30T11:30:00Z' }),
    json({ ...sample, startedAt: '2026-11-07T11:30:00+00:00' }),
    json({ ...sample, expiresAt: sample.startedAt }),
    json({ ...sample, expiresAt: '2026-11-07T11:29:59Z' }),
    json({ ...sample, expiresAt: '2026-11-08T11:30:00.001Z' }),
  ]) assert.throws(() => parseCarantina(invalid), Error, invalid)
  assert.deepEqual(parseCarantina(json()), [])
})

test('fiecare intrare cere motiv și referințe distincte pentru PASS și FAIL', async () => {
  const { parseCarantina } = await load()
  for (const entry of [
    { ...sample, reason: ' ' },
    { ...sample, evidence: undefined },
    { ...sample, evidence: { passed: sample.evidence.passed } },
    { ...sample, evidence: { ...sample.evidence, failed: '' } },
    { ...sample, evidence: { ...sample.evidence, failed: sample.evidence.passed } },
    { ...sample, evidence: { ...sample.evidence, ignored: 'extra' } },
  ]) assert.throws(() => parseCarantina(json(entry)), /T001.*(?:motiv|dovad)/i)
})

test('comanda Rapid întoarce cod nenul și un diagnostic pentru o intrare expirată', t => {
  assert.ok(existsSync(lib), 'Comanda Rapid trebuie să existe.')
  const parent = tmpdir()
  const root = mkdtempSync(join(parent, 'creator-carantina-'))
  t.after(() => {
    assert.equal(dirname(root), parent)
    rmSync(root, { recursive: true, force: true })
  })
  const registryPath = join(root, 'CARANTINA.json')
  const playlistPath = join(root, 'PLAYLIST.md')
  writeFileSync(playlistPath, playlist)
  const run = () => {
    const result = spawnSync(process.execPath, [fileURLToPath(lib), '--registru', registryPath, '--playlist', playlistPath], { encoding: 'utf8' })
    assert.ifError(result.error)
    return result
  }
  writeFileSync(registryPath, json({ ...sample, startedAt: '2020-01-01T00:00:00Z', expiresAt: '2020-01-02T00:00:00Z' }))
  const red = run()
  assert.equal(red.status, 1)
  assert.match(red.stderr, /T001.*expirat/i)
  writeFileSync(registryPath, json())
  const green = run()
  assert.equal(green.status, 0, green.stderr)
  assert.match(green.stdout, /\b0\b/)
})
