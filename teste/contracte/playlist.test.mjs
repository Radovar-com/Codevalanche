import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parsePlaylist, summarizeResults, resolveTestProfile } from '../lib/playlist.mjs'

test('playlistul are 15 coduri P1 unice și pași/rezultate lizibile', () => {
  const rows = parsePlaylist(readFileSync(new URL('../PLAYLIST.md', import.meta.url), 'utf8'))
  const p1 = rows.filter(row => row.priority === 'P1')
  assert.equal(p1.length, 15)
  assert.deepEqual(p1.map(row => row.id), Array.from({ length: 15 }, (_, i) => `T${String(i + 1).padStart(3, '0')}`))
  assert.ok(rows.every(row => row.action.length > 20 && row.expected.length > 20))
})

test('refuză ID duplicat, prioritate greșită și rând fără rezultat', () => {
  const row = '| T001 | P1 | Deschide aplicația de test. | Acasă este afișată. |'
  assert.throws(() => parsePlaylist(`${row}\n${row}`), /duplicat/)
  assert.throws(() => parsePlaylist(row.replace('P1', 'P0')), /prioritate/)
  assert.throws(() => parsePlaylist(row.replace('Acasă este afișată.', '')), /rezultat/)
})

test('un P1 omis, lipsă sau picat nu poate deveni verde', () => {
  const rows = parsePlaylist('| T001 | P1 | Pornește aplicația. | Se vede Acasă. |\n| T002 | P2 | Deschide proiectul. | Se văd fișierele. |')
  assert.equal(summarizeResults(rows, [{ id: 'T001', status: 'passed' }], 'P1').exitCode, 0)
  for (const status of ['failed', 'skipped', 'timedOut', 'interrupted']) {
    assert.equal(summarizeResults(rows, [{ id: 'T001', status }], 'P1').exitCode, 1)
  }
  assert.equal(summarizeResults(rows, [], 'P1').exitCode, 1)
  assert.equal(summarizeResults(rows, [{ id: 'T001', status: 'passed' }], 'Tot').exitCode, 1)
})

test('datele de test așteptate nu sunt numărate ca eșecuri sau succese', () => {
  const rows = parsePlaylist('| T002 | P1 | Se conectează cu un cont de test. | Contul este conectat. |')
  const result = summarizeResults(rows, [{ id: 'T002', status: 'awaiting-data' }], 'P1')
  assert.equal(result.passed, 0)
  assert.equal(result.failed, 0)
  assert.equal(result.awaitingData, 1)
  assert.equal(result.complete, false)
  assert.equal(result.exitCode, 1)
})

test('profilul este fix și nu poate fi suprascris cu profilul personal', () => {
  assert.equal(resolveTestProfile('C:\\Users\\Test\\AppData\\Roaming'), 'C:\\Users\\Test\\AppData\\Roaming\\creator-desktop-test')
  for (const root of ['', 'relative', 'C:\\Users\\Test\\AppData\\Roaming\\creator-desktop', '\\\\server\\share']) {
    assert.throws(() => resolveTestProfile(root), /profil/)
  }
})
