// Native agents_upkeep runs restart-resume in the same thread between the
// tenant sweep and the next 60-second beat. Playlist emits every tenant sweep.
const initialDelayMs = 15_000
const beatIntervalMs = 60_000
export const k3SchedulerTenant = 'local-dev'
export const k3Title = 'K3 · Quit cât lucrează agentul: la repornire rularea e întreruptă și ciorna e la loc (Codex)'
export const k3CaptureName = 'K3-dupa-quit'
export const k3Steps = ['Pornești o treabă lungă și scrii o ciornă', 'Închizi aplicația (Quit) și o pornești din nou'] as const

type Sweep = { utc: string, elapsedMs: number }

export function postQuitResumeSweeps(log: string, startedAt: number): Sweep[] {
  return postQuitResumeWitness(log, startedAt).sweeps
}

export function postQuitResumeWitness(log: string, startedAt: number) {
  const rows = /^(\S+) \+(\d+\.\d{3})ms \[info\] \[codevalanche-desktop\] (background beat|background resume sweep|boot\.native\.fn3-parked-work) (\{.*\})$/gmu
  let beat: number | null = null
  let ledgerReady = false
  const sweeps: Sweep[] = []
  const lines: string[] = []
  for (const [, utc, elapsed, event, body] of log.matchAll(rows)) {
    if (!(Date.parse(utc) >= startedAt)) continue
    let details
    try { details = JSON.parse(body) } catch { continue }
    const elapsedMs = Number(elapsed)
    // Keep only the fields that prove the scheduling boundary.
    const keep = (safe: object) => lines.push(utc + ' +' + elapsed
      + 'ms [info] [codevalanche-desktop] ' + event + ' ' + JSON.stringify(safe))
    if (event === 'background beat') {
      if (beat !== null || details.enabled !== true || details.resumeSweep !== true) return { sweeps: [], lines: [] }
      beat = elapsedMs
      keep({ enabled: true, resumeSweep: true })
      continue
    }
    if (event === 'boot.native.fn3-parked-work') {
      if (ledgerReady || details.schema !== 'codevalanche.desktop.boot-timeline@1' || details.event !== 'native.fn3-parked-work'
        || details.utc !== utc || details.outcome !== 'ok') return { sweeps: [], lines: [] }
      ledgerReady = true
      keep({ schema: details.schema, event: details.event, utc, outcome: 'ok' })
      continue
    }
    if (!ledgerReady || beat === null || elapsedMs < beat + initialDelayMs || details.tenant !== k3SchedulerTenant
      || details.report?.refusal !== null) continue
    const first = sweeps[0]
    if (!first || (sweeps.length === 1 && elapsedMs >= first.elapsedMs + beatIntervalMs && utc > first.utc)) {
      sweeps.push({ utc, elapsedMs })
      keep({ tenant: k3SchedulerTenant, report: { refusal: null } })
    }
  }
  return { sweeps, lines }
}
