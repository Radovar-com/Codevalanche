// Independent assertions on the measurements emitted by t05Serie.
// The external t05-verdict.mjs is not shipped with the 1.1.85 source.
export function verdictApasare(m) {
  const { motor = {}, transcript = {}, coada = {}, reluare = {} } = m
  const expected = coada.asteptat?.[0]
  function paused(rows) {
    if (!expected?.id || !expected.text || !Array.isArray(rows)) return false
    const matches = rows.filter(row => row.id === expected.id || row.text?.includes(expected.text))
    return matches.length === 1 && matches[0].id === expected.id && matches[0].pauza === true &&
      matches[0].text?.includes(expected.text) === true
  }
  const reguli = {
    inLucru: m.activ === true && m.mesajInCoada === true && m.campGol === true,
    buton: m.stopVizibilInainte === true && m.buton?.disparut === true,
    aceeasiTura: !!motor.runId && m.cancelRequests === 1 && m.cancelRequest === true && m.cancelRequestRunId === motor.runId,
    oprire: motor.cancelRequested === true && motor.terminal === 'run.cancelled' && motor.evenimentePostTerminal === 0,
    faraPornireAutomata: motor.rulariNoiAutomate === 0 && transcript.echoInainteDeReluare === 0 &&
      transcript.bubbleLivrataInainteDeReluare === 0,
    transcript: transcript.partial >= 1 && transcript.delta === 0 && transcript.textNouDupaInchidere === false,
    pauza: paused(coada.dupaStop), redeschidere: paused(coada.dupaReopen),
    ciorna: m.ciornaPastrata === true,
    reluare: reluare.efectuata === true && reluare.runuriNoi === 1 && reluare.bubbleLivrata === 1 &&
      reluare.randDisparut === true && reluare.terminat === true,
  }
  const motive = Object.keys(reguli).filter(key => reguli[key] !== true)
  return { ok: !motive.length, reguli, motive }
}
