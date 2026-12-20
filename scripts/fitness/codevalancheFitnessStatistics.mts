/**
 * P4 (9 Oct 2026): THE STATISTICAL METHOD OF THE ENGINEERING FITNESS GATES,
 * AS FUNCTIONS. Observe mode only: nothing here is a threshold, and nothing
 * here decides a build. A gate that uses these numbers needs the repetitions,
 * the precision, the number of comparisons, the correction and the material
 * floor recorded and approved first (spec P4), after the observe baseline.
 *
 * The method, exactly as the specification states it:
 *   - quantiles are NEAREST-RANK (p50, p95): the value at rank ceil(p/100 * n)
 *     of the sorted samples, never an interpolation between two samples;
 *   - the resampling unit is the INDEPENDENT SESSION: a bootstrap replicate
 *     draws whole sessions (clusters) with replacement and keeps every sample
 *     of a drawn session together; a paired comparison draws whole PAIRS, so a
 *     baseline session and its candidate session always travel together;
 *   - Delta = statistic(candidate) - statistic(baseline), computed on each
 *     replicate from the pooled samples of each side -- NOT the p95 of the
 *     per-pair differences;
 *   - noise N = upper95(p95(abs(controlB - controlA))): two control runs of the
 *     SAME artifact, paired session by session and sample by sample;
 *   - tolerance T = max(N, approved material floor);
 *   - regression when lower95(Delta) > T, improvement when upper95(Delta) < -T,
 *     otherwise inconclusive. Too little data is `not_measured`, never a zero.
 *
 * Everything is deterministic for a given seed: the same samples and the same
 * seed give the same interval, so a receipt's interval can be recomputed from
 * its raw samples.
 */

/** A deterministic generator in [0, 1): mulberry32 over a 32-bit seed. */
export function createFitnessSeededRandom(seed: number): () => number {
  if (!Number.isSafeInteger(seed)) throw new RangeError(`fitness_seed_not_integer:${seed}`)
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Nearest-rank quantile: the sorted sample at rank ceil(p/100 * n), 1-based.
 * `null` for no samples -- a missing quantile is never reported as 0. A sample
 * that is not a finite number is refused: a failed measurement belongs in the
 * receipt's failures, not silently dropped from the statistic.
 */
export function nearestRankQuantile(values: readonly number[], percentile: number): number | null {
  if (!(percentile > 0 && percentile <= 100)) throw new RangeError(`fitness_percentile_out_of_range:${percentile}`)
  if (values.length === 0) return null
  for (const value of values) if (!Number.isFinite(value)) throw new RangeError(`fitness_sample_not_finite:${value}`)
  const sorted = [...values].sort((left, right) => left - right)
  const rank = Math.ceil((percentile / 100) * sorted.length)
  return sorted[Math.max(1, rank) - 1]!
}

export type FitnessStatistic = (values: readonly number[]) => number | null

export const fitnessP50: FitnessStatistic = (values) => nearestRankQuantile(values, 50)
export const fitnessP95: FitnessStatistic = (values) => nearestRankQuantile(values, 95)

export type FitnessInterval = {
  ok: true
  point: number
  lower95: number
  upper95: number
  iterations: number
  units: number
  seed: number
}
export type FitnessIntervalRefusal = {
  ok: false
  reason: "insufficient_sessions" | "empty_session" | "unequal_pair_lengths" | "statistic_undefined"
  units: number
}

export const FITNESS_DEFAULT_BOOTSTRAP_ITERATIONS = 2000
export const FITNESS_DEFAULT_MIN_SESSIONS = 5

type BootstrapOptions = { iterations?: number; seed: number; minSessions?: number }

function bootstrapSettings(options: BootstrapOptions) {
  const iterations = options.iterations ?? FITNESS_DEFAULT_BOOTSTRAP_ITERATIONS
  const minSessions = options.minSessions ?? FITNESS_DEFAULT_MIN_SESSIONS
  if (!Number.isSafeInteger(iterations) || iterations < 100) throw new RangeError(`fitness_bootstrap_iterations:${iterations}`)
  if (!Number.isSafeInteger(minSessions) || minSessions < 2) throw new RangeError(`fitness_min_sessions:${minSessions}`)
  return { iterations, minSessions, random: createFitnessSeededRandom(options.seed) }
}

/** The 2.5th and 97.5th nearest-rank percentiles of the replicate statistics. */
function percentileInterval(replicates: readonly number[]): { lower95: number; upper95: number } {
  return { lower95: nearestRankQuantile(replicates, 2.5)!, upper95: nearestRankQuantile(replicates, 97.5)! }
}

function pooled(clusters: readonly (readonly number[])[]): number[] {
  const values: number[] = []
  for (const cluster of clusters) values.push(...cluster)
  return values
}

/**
 * The statistic of the pooled samples, with a 95% percentile-bootstrap
 * interval whose resampling unit is the session: each replicate draws
 * `clusters.length` whole sessions with replacement.
 */
export function clusterBootstrapInterval(input: BootstrapOptions & {
  clusters: readonly (readonly number[])[]
  statistic: FitnessStatistic
}): FitnessInterval | FitnessIntervalRefusal {
  const { iterations, minSessions, random } = bootstrapSettings(input)
  const clusters = input.clusters
  if (clusters.length < minSessions) return { ok: false, reason: "insufficient_sessions", units: clusters.length }
  if (clusters.some((cluster) => cluster.length === 0)) return { ok: false, reason: "empty_session", units: clusters.length }
  const point = input.statistic(pooled(clusters))
  if (point === null) return { ok: false, reason: "statistic_undefined", units: clusters.length }
  const replicates: number[] = []
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const drawn: (readonly number[])[] = []
    for (let index = 0; index < clusters.length; index += 1) drawn.push(clusters[Math.floor(random() * clusters.length)]!)
    const value = input.statistic(pooled(drawn))
    if (value === null) return { ok: false, reason: "statistic_undefined", units: clusters.length }
    replicates.push(value)
  }
  return { ok: true, point, ...percentileInterval(replicates), iterations, units: clusters.length, seed: input.seed }
}

export type FitnessPairedSessions = { baseline: readonly number[]; candidate: readonly number[] }

/**
 * Delta = statistic(candidate) - statistic(baseline), with a 95% interval from
 * a bootstrap that draws whole PAIRS: the baseline session and the candidate
 * session of a pair are always drawn together, and every sample of each stays
 * in its session.
 */
export function pairedBootstrapDelta(input: BootstrapOptions & {
  pairs: readonly FitnessPairedSessions[]
  statistic: FitnessStatistic
}): FitnessInterval | FitnessIntervalRefusal {
  const { iterations, minSessions, random } = bootstrapSettings(input)
  const pairs = input.pairs
  if (pairs.length < minSessions) return { ok: false, reason: "insufficient_sessions", units: pairs.length }
  if (pairs.some((pair) => pair.baseline.length === 0 || pair.candidate.length === 0)) {
    return { ok: false, reason: "empty_session", units: pairs.length }
  }
  const delta = (drawn: readonly FitnessPairedSessions[]): number | null => {
    const candidate = input.statistic(pooled(drawn.map((pair) => pair.candidate)))
    const baseline = input.statistic(pooled(drawn.map((pair) => pair.baseline)))
    return candidate === null || baseline === null ? null : candidate - baseline
  }
  const point = delta(pairs)
  if (point === null) return { ok: false, reason: "statistic_undefined", units: pairs.length }
  const replicates: number[] = []
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const drawn: FitnessPairedSessions[] = []
    for (let index = 0; index < pairs.length; index += 1) drawn.push(pairs[Math.floor(random() * pairs.length)]!)
    const value = delta(drawn)
    if (value === null) return { ok: false, reason: "statistic_undefined", units: pairs.length }
    replicates.push(value)
  }
  return { ok: true, point, ...percentileInterval(replicates), iterations, units: pairs.length, seed: input.seed }
}

export type FitnessControlPair = { a: readonly number[]; b: readonly number[] }

/**
 * Noise N = upper95(p95(abs(controlB - controlA))). The two controls measure
 * the SAME artifact; session k of B is paired with session k of A and sample i
 * with sample i, so the sessions of a pair must have the same length. The p95
 * of the pooled absolute differences is bootstrapped over pairs; N is the
 * upper bound of its 95% interval.
 */
export function controlNoiseUpper95(input: BootstrapOptions & { pairs: readonly FitnessControlPair[] }): FitnessInterval | FitnessIntervalRefusal {
  if (input.pairs.some((pair) => pair.a.length !== pair.b.length)) {
    return { ok: false, reason: "unequal_pair_lengths", units: input.pairs.length }
  }
  const differences = input.pairs.map((pair) => pair.b.map((value, index) => Math.abs(value - pair.a[index]!)))
  return clusterBootstrapInterval({ ...input, clusters: differences, statistic: fitnessP95 })
}

export type FitnessVerdict =
  | { verdict: "regression" | "improvement" | "inconclusive"; tolerance: number; noise: number; materialFloor: number; reason: string }
  | { verdict: "not_measured"; tolerance: null; reason: string }

/**
 * T = max(N, approved material floor); regression when lower95(Delta) > T,
 * improvement when upper95(Delta) < -T, otherwise inconclusive. A missing
 * interval, a missing noise estimate or a floor nobody approved is
 * `not_measured` with its reason -- never a pass and never a zero.
 */
export function classifyFitnessDelta(input: {
  delta: FitnessInterval | FitnessIntervalRefusal | null
  noise: FitnessInterval | FitnessIntervalRefusal | null
  materialFloor: number | null
}): FitnessVerdict {
  if (!input.delta) return { verdict: "not_measured", tolerance: null, reason: "delta_missing" }
  if (!input.delta.ok) return { verdict: "not_measured", tolerance: null, reason: `delta_${input.delta.reason}` }
  if (!input.noise) return { verdict: "not_measured", tolerance: null, reason: "noise_missing" }
  if (!input.noise.ok) return { verdict: "not_measured", tolerance: null, reason: `noise_${input.noise.reason}` }
  if (input.materialFloor === null) return { verdict: "not_measured", tolerance: null, reason: "material_floor_not_approved" }
  if (!Number.isFinite(input.materialFloor) || input.materialFloor < 0) throw new RangeError(`fitness_material_floor:${input.materialFloor}`)
  const noise = input.noise.upper95
  const tolerance = Math.max(noise, input.materialFloor)
  const base = { tolerance, noise, materialFloor: input.materialFloor }
  if (input.delta.lower95 > tolerance) return { verdict: "regression", ...base, reason: "lower95_delta_above_tolerance" }
  if (input.delta.upper95 < -tolerance) return { verdict: "improvement", ...base, reason: "upper95_delta_below_negative_tolerance" }
  return { verdict: "inconclusive", ...base, reason: "interval_within_tolerance" }
}
