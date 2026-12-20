export function verificaCadre({t0, cadre, cheie, ancora, capat, roata}) {
  if (!Number.isFinite(t0)) return false
  const dupaClic = cadre.filter(row => row.src === 'f' && row.e >= t0)
  const primul = dupaClic.findIndex(row => row.n > 0)
  if (primul < 0) return false
  const cuContinut = dupaClic.slice(primul)
  if (cuContinut.length < 10 || cuContinut.some(row => row.cheie !== cheie || !(row.n > 0))) return false
  const faraControlManual = cuContinut.filter(row => roata == null || row.e < roata)
  if (!faraControlManual.length) return false
  if (capat) return faraControlManual.every(row => Number.isFinite(row.dfb) && Math.abs(row.dfb) <= 2)
  return Number.isFinite(ancora) && faraControlManual.every(row => Number.isFinite(row.off) && Math.abs(row.off - ancora) <= 1)
}
