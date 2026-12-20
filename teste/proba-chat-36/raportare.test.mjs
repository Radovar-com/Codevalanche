import assert from 'node:assert/strict'
import test from 'node:test'
import { verdictPasi } from './verifica-pasi.mjs'
import { ts, fisier, sursa, raportInstalare, evenimenteMotor, urmarireStop } from './raportare.ts'

test('spec-ul tratează fiecare excepție și folosește raportul instalării', () => {
  const goale = []
  function vizita(n) {
    if (ts.isCatchClause(n) && !n.block.statements.length) goale.push(fisier.getLineAndCharacterOfPosition(n.getStart()).line + 1)
    ts.forEachChild(n, vizita)
  }
  vizita(fisier)
  assert.deepEqual(goale, [])
  assert.match(sursa, /rec\('adaptor-local-motor-instalat', raportInstalare\(inst,/u)
})

test('rezultatul motorului rămâne identic, inclusiv instalarea omisă', () => {
  for (const ok of [true, false, null]) {
    const inst = { ok, status: ok === null ? 0 : ok ? 200 : 500, error: ok === false ? 'test' : null, message: 'test' }
    const raport = raportInstalare(inst, 1.5)
    assert.deepEqual(raport, { ...inst, informativ: true, sec: 1.5 })
    const jurnal = [{ pas: 'pornire', ok: true }, { pas: 'motor', ...raport }, { pas: 'video', ok: true }]
      .map(r => JSON.stringify({ rulare: 'sintetic', ...r })).join('\n')
    assert.equal(verdictPasi(jurnal, ['motor']).ok, ok === true)
  }
})

test('jurnalul tolerează doar coada neterminată și nu divulgă textul', () => {
  const linie = JSON.stringify({ runId: 'run_a', seq: 1, kind: 'run.started', ts: 't', payload: { text: 'privat', workspace: { conversationId: 'c' } } })
  const primul = [{ runId: 'run_a', seq: 1, kind: 'run.started', ts: 't', conv: 'c', reason: null, cod: null }]
  assert.deepEqual(evenimenteMotor(linie), primul)
  assert.deepEqual(evenimenteMotor(linie + '\r\n{"run'), primul)
  assert.deepEqual(evenimenteMotor(linie + '\n' + linie + '\n'), [...primul, ...primul])
  assert.throws(() => evenimenteMotor(linie + '\nprivat\n'), /^Error: .*linia 2$/u)
  assert.throws(() => evenimenteMotor('null'), /linia 1/u)
})

test('urmele Stop separă erorile de cereri și nu păstrează adresa invalidă', async () => {
  const { urmeCerere, onReq, onFin } = urmarireStop(Date.now())
  const q = { url: () => 'https://test.invalid/run_a/cancel?privat', response: async () => ({ status: () => 204 }) }
  onReq({ url: () => 'https://test.invalid/altceva' })
  onReq(q)
  await onFin(q)
  onReq({ url: () => 'privat' })
  await onFin({ ...q, response: async () => { throw new Error('privat') } })
  assert.deepEqual(urmeCerere.map(r => r.ev), ['cerere', 'raspuns', 'eroare-cerere', 'eroare-raspuns'])
  assert.equal(urmeCerere[0].runId, 'run_a')
  assert.equal(urmeCerere[1].status, 204)
  assert.doesNotMatch(JSON.stringify(urmeCerere), /privat/u)
})
