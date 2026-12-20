import { verdictApasare as verificaMasuratori } from '../../scripts/resurse/queue-verdict.mjs'

export function verdictApasare(m = {}) {
  const { reguli } = verificaMasuratori(m)
  const expected = m.coada?.asteptat ?? []
  reguli.toateRandurile = expected.length > 0 && ['dupaStop', 'dupaReopen'].every(key => {
    const rows = m.coada[key]
    return rows?.length === expected.length && expected.every((item, index) => item.id && item.text &&
      item.id === rows[index].id && rows[index].pauza === true && rows[index].text?.includes(item.text))
  }) && (expected.length === 1 || m.secundarNelivrat === true)
  const { cerereSeq, terminalSeq, nrCereri } = m.motor ?? {}
  reguli.ordine = Number.isSafeInteger(cerereSeq) && Number.isSafeInteger(terminalSeq) &&
    cerereSeq >= 0 && cerereSeq < terminalSeq && nrCereri === 1
  reguli.identitateInitiala = !!m.idInainte && expected.length > 0 &&
    m.idInainte === m.coada.asteptat[0].id
  reguli.partialUnic = m.transcript?.partial === 1
  const motive = Object.keys(reguli).filter(key => reguli[key] !== true)
  if (m.msStopVizibilInainteDeClic < 450 && m.cancelRequests === 0) motive.push('apasare-in-garda-de-trimitere')
  return { ok: !motive.length, reguli, motive }
}

export function aplicaInjectie(m, tip) {
  const copie = structuredClone(m)
  switch (tip) {
    case 'ascunde-buton':
      Object.assign(copie, { cancelRequests: 0, cancelRequest: false, cancelRequestRunId: null })
      Object.assign(copie.motor, { cancelRequested: false, terminal: null })
      copie.transcript.textNouDupaInchidere = true
      break
    case 'ignora-intrerupere':
      Object.assign(copie.motor, { terminal: 'run.finished', evenimentePostTerminal: 1 })
      copie.transcript.textNouDupaInchidere = true
      break
    case 'porneste-coada':
      copie.motor.rulariNoiAutomate = 1
      Object.assign(copie.transcript, { bubbleLivrataInainteDeReluare: 1, echoInainteDeReluare: 1 })
      Object.assign(copie.coada, { dupaStop: [], dupaReopen: [] })
      break
    default: throw Error('Injecție T05 necunoscută')
  }
  return copie
}

export function queueWitness(doc, conversationId, expected, visible, paused) {
  if (!conversationId || doc?.conversationId !== conversationId || !doc.queueGeneration ||
      !Array.isArray(doc.rows) || doc.rows.length !== expected.length ||
      (paused && (!doc.dispatchPaused || doc.dispatchPauseReason !== 'stopped'))) throw Error('T05 queue snapshot mismatch')
  const rows = expected.map((text, index) => {
    const row = doc.rows[index]
    if (row.payload?.body !== text || !row.rowId?.startsWith('pqr_') || !row.payload.id) throw Error('T05 queue row mismatch')
    const match = visible.filter(item => item.text.includes(text))
    if (match.length > 1 || (paused && match.length !== 1)) throw Error('T05 missing or duplicate visible queue row')
    const item = match[0]
    // Matching by text alone would sort a reversed UI back into disk order.
    if (paused && (!item?.id || item !== visible[index])) throw Error('T05 missing identity or reversed UI order')
    if (item?.id && ![row.payload.id, row.rowId, 'queued-message-' + row.payload.id, 'queued-message-' + row.rowId].includes(item.id))
      throw Error('T05 conflicting UI identity ' + item.id)
    return { ...item, text: item?.text ?? text, id: [doc.queueGeneration, row.rowId, row.payload.id].join('/'), uiId: item?.id ?? null }
  })
  if (new Set(rows.map(r => r.id)).size !== expected.length || (paused && visible.length !== expected.length))
    throw Error('T05 unexpected queue size')
  return rows
}
