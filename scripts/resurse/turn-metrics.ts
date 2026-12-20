export type ClickClock = { click: number, text: number, delay: number, skew: number }
type Trace = { outcome: string, steps: { step: string, ms: number }[], time: string, totalMs: number }
export type Timing = ReturnType<typeof measureTurn>

export function measureTurn(row: Trace, interval: number, clock: ClickClock) {
  const marker = row.steps.at(-1)?.step
  if (!(marker === 'handed_to_kept_cli' && row.outcome === 'kept_cli' ||
        marker === 'process_started' && row.outcome === 'started')) throw Error('Missing handoff')
  const steps: Record<string, number> = Object.create(null)
  for (const { step, ms } of row.steps) {
    if (!Number.isFinite(ms) || ms < 0) throw Error('Invalid stage')
    steps[step] = (steps[step] ?? 0) + ms
  }
  const clickToHandoffMs = Date.parse(row.time) - clock.click
  const clickToTextMs = clock.text - clock.click
  const { totalMs } = row
  if (![clickToHandoffMs, clickToTextMs, totalMs, clock.delay, interval].every(ms => Number.isFinite(ms) && ms >= 0) ||
      clock.click <= 0 || !Number.isFinite(clock.skew)) throw Error('Invalid clock')
  return { interval, marker, totalMs, clickToHandoffMs, clickToTextMs, outsideMs: clickToHandoffMs - totalMs,
    eventDeliveryMs: clock.delay, clockOffsetMs: clock.skew, steps }
}

const stages = ['plan.transport_read', 'plan.tools_bridge_ready', 'acquire.models_read']
function group(rows: Timing[]) {
  if (!rows.length) return null
  const stats = (series: number[]) => {
    const sorted = series.slice().sort((a,b) => a - b)
    const median = (sorted[Math.floor((sorted.length-1)/2)]! + sorted[Math.floor(sorted.length/2)]!) / 2
    return { n: sorted.length, median, max: sorted.at(-1)! }
  }
  const keys = new Set(rows.flatMap(r => Object.keys(r.steps)))
  const steps = Object.fromEntries([...keys].map(k => [k, stats(rows.filter(r => k in r.steps).map(r => r.steps[k]!))]))
  const complete = stages.every(k => steps[k]?.n === rows.length)
  return { ...stats(rows.map(r => r.totalMs)), steps,
    clickToHandoffMs: stats(rows.map(r => r.clickToHandoffMs)),
    clickToTextMs: stats(rows.map(r => r.clickToTextMs)), outsideMs: stats(rows.map(r => r.outsideMs)),
    combined: complete ? stats(rows.map(r => stages.reduce((s,k) => s + r.steps[k]!, 0))) : null,
    sumOfMedians: complete ? stages.reduce((s,k) => s + steps[k]!.median, 0) : null }
}
export function summarize(rows: Timing[]) {
  return { all: group(rows), kept: group(rows.filter(row => row.marker === 'handed_to_kept_cli')),
    started: group(rows.filter(row => row.marker === 'process_started')) }
}
