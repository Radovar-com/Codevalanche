import test from 'node:test'
import assert from 'node:assert/strict'
import { verdictApasare, aplicaInjectie } from './t05-verdict.mjs'

const paused = { id: 'm', text: 'QUEUED-1: test', pauza: true }
const sample = {
  activ: true, mesajInCoada: true, stopVizibilInainte: true, campGol: true, buton: { disparut: true },
  cancelRequests: 1, cancelRequest: true, cancelRequestRunId: 'original',
  idInainte: 'm', motor: { cerereSeq: 2, terminalSeq: 4, nrCereri: 1, runId: 'original', cancelRequested: true, terminal: 'run.cancelled',
    evenimentePostTerminal: 0, rulariNoiAutomate: 0 },
  transcript: { partial: 1, delta: 0, echoInainteDeReluare: 0, bubbleLivrataInainteDeReluare: 0, textNouDupaInchidere: false },
  coada: { asteptat: [paused], dupaStop: [paused], dupaReopen: [paused] },
  ciornaPastrata: true, reluare: { efectuata: true, runuriNoi: 1, bubbleLivrata: 1, randDisparut: true, terminat: true },
}
test('queue is paused until an explicit single retry, including after a reopen', () => {
  assert.equal(verdictApasare(sample).ok, true)
  assert.equal(verdictApasare({}).ok, false)
  for (const change of [
    m => m.motor.rulariNoiAutomate++, m => m.motor.evenimentePostTerminal++,
    m => { m.motor.terminal = 'run.finished' }, m => { m.cancelRequestRunId = 'wrong' },
    m => { m.ciornaPastrata = false }, m => m.cancelRequests++,
    m => { m.coada.dupaReopen = [{ ...paused, id: 'other' }] },
    m => { m.coada.dupaStop = [{ ...paused, pauza: false }] },
    m => { m.coada.dupaReopen = [] }, m => m.coada.dupaStop.push(paused),
    m => { m.transcript.textNouDupaInchidere = true }, m => m.transcript.echoInainteDeReluare++,
    m => m.reluare.runuriNoi++, m => m.reluare.bubbleLivrata++,
  ]) {
    const row = structuredClone(sample)
    change(row)
    assert.equal(verdictApasare(row).ok, false, change.toString())
  }
})
for (const tip of ['ascunde-buton', 'ignora-intrerupere', 'porneste-coada']) {
  test(tip, () => {
    assert.equal(verdictApasare(aplicaInjectie(sample, tip)).ok, false)
    assert.equal(verdictApasare(sample).ok, true)
  })
}
for (const [cause, alter] of Object.entries({
  order: m => { m.motor.cerereSeq = 4 }, duplicate: m => m.motor.nrCereri++,
  missing: m => delete m.motor.terminalSeq, identity: m => { m.idInainte = 'x' },
  early: m => m.transcript.echoInainteDeReluare++, repeated: m => m.transcript.partial++,
  cancelled: m => { m.motor.cancelRequested = false }, draft: m => { m.ciornaPastrata = false },
  lost: m => { m.coada.dupaStop = [] }, retry: m => { m.reluare.runuriNoi = 0 },
  delivered: m => m.transcript.bubbleLivrataInainteDeReluare++, post: m => m.motor.evenimentePostTerminal++,
  delta: m => m.transcript.delta++, wrongRun: m => { m.cancelRequestRunId = 'different' },
  extraRetry: m => m.reluare.bubbleLivrata++,
})) test(cause, () => {
  const m = structuredClone(sample)
  alter(m)
  assert.equal(verdictApasare(m).ok, false)
})
import { queueWitness } from './t05-verdict.mjs'
test('the first Stop checks both queued rows, including order, identity and pause', () => {
  const expected = ['QUEUED-1:', 'QUEUED-1b:']
  const doc = { conversationId: 'c', queueGeneration: 'g', dispatchPaused: true, dispatchPauseReason: 'stopped',
    rows: expected.map((body, i) => ({ rowId: 'pqr_' + i, payload: { id: 'm' + i, body } })) }
  const visible = expected.map((text, i) => ({ id: 'queued-message-m' + i, text, pauza: true }))
  const rows = queueWitness(doc, 'c', expected, visible, true)
  const m = { ...sample, idInainte: rows[0].id, secundarNelivrat: true, coada: { asteptat: rows, dupaStop: rows, dupaReopen: rows } }
  assert.equal(verdictApasare(m).ok, true)
  assert.equal(verdictApasare({ ...m, secundarNelivrat: false }).ok, false)
  for (const bad of [rows.slice(0, 1), [...rows].reverse(), [rows[0], { ...rows[1], id: 'other' }], [rows[0], { ...rows[1], pauza: false }]]) {
    assert.equal(verdictApasare({ ...m, coada: { ...m.coada, dupaReopen: bad } }).ok, false)
  }
  assert.throws(() => queueWitness(doc, 'c', expected, visible.slice(0, 1), true))
  assert.throws(() => queueWitness(doc, 'c', expected, [...visible].reverse(), true))
  assert.throws(() => queueWitness(doc, 'c', expected, [visible[0], { ...visible[1], id: null }], true))
  assert.throws(() => queueWitness(doc, 'c', expected, [visible[0], { ...visible[1], id: 'other' }], true))
  assert.throws(() => queueWitness({ ...doc, dispatchPaused: false }, 'c', expected, visible, true))
  assert.throws(() => queueWitness(doc, 'other', expected, visible, true))
})
