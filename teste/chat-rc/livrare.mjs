export function verificaCiorna({observatie, bule, ciorna, cereri, acceptari, tura, intarziereCeruta = false, confirmareRetinuta = false}) {
  if (intarziereCeruta && !confirmareRetinuta) return false
  if (observatie.bule !== bule || observatie.valoareCamp !== ciorna ||
      cereri.length !== bule || acceptari.length !== bule || !tura) return false
  if (cereri.some(row => !row.messageId || !row.runId) ||
      new Set(cereri.map(row => row.messageId)).size !== bule ||
      new Set(cereri.map(row => row.runId)).size !== 1) return false
  return acceptari.every(row => row.pid === tura.pid && row.turnId === tura.turnId) &&
    new Set(acceptari.map(row => row.seq)).size === bule
}
