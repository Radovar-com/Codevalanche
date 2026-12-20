/** Offline local-engine comparisons. No runtime calls, prompt text or launch authority. */
export type LocalPerformanceCase = {
  runId: string
  traceRunId?: string
  candidateId: string
  taskId: string
  artifactSha256: string
  runtimeSha256: string
  deviceFingerprint: string
  correct: boolean
}
export type MetricSummary = { count: number; median: number | null; p95: number | null }
const LOCAL_PERFORMANCE_METRICS = [
  "preSpawnMs", "firstVisibleWordMs", "runTotalMs", "totalInferenceMs", "secondsPerStep", "prefillTokensPerSecond",
  "decodeTokensPerSecond", "cachedInputTokens", "cacheHitFraction", "peakRamBytes", "peakDeviceBytes",
] as const
type LocalPerformanceMetric = typeof LOCAL_PERFORMANCE_METRICS[number]
type SampleMetrics = Record<LocalPerformanceMetric, number[]>
export type LocalPerformanceSample = LocalPerformanceCase & {
  loadState: "cold" | "warm" | "unknown"
  metrics: SampleMetrics
  requestCount: number
  failedRequests: number
}
type RecordValue = Record<string, unknown>
const record = (value: unknown): RecordValue | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
const integer = (value: unknown): number | null => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null
const text = (value: unknown): string | null => typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null

export function summarizeLocalMetric(values: readonly number[]): MetricSummary {
  const sorted = values.filter(value => number(value) !== null).toSorted((a, b) => a - b)
  if (!sorted.length) return { count: 0, median: null, p95: null }
  const middle = Math.floor(sorted.length / 2)
  return { count: sorted.length, median: sorted.length % 2 ? sorted[middle] : sorted[middle - 1] / 2 + sorted[middle] / 2, p95: sorted[Math.ceil(sorted.length * .95) - 1] }
}

function emptyMetrics(): SampleMetrics {
  return Object.fromEntries(LOCAL_PERFORMANCE_METRICS.map(key => [key, [] as number[]])) as SampleMetrics
}

/** Manifest identities must be supplied by the measurement owner, never guessed from prompt content. */
export function readLocalPerformanceMeasurements(input: {
  cases: readonly LocalPerformanceCase[]
  events: readonly unknown[]
  receipts?: readonly unknown[]
}): { samples: LocalPerformanceSample[]; uncorrelatedEvents: number; uncorrelatedReceipts: number } {
  const samples = new Map<string, LocalPerformanceSample>()
  const aliases = new Map<string, string>()
  for (const entry of input.cases) {
    if (!entry.runId || samples.has(entry.runId)) throw new Error("local_measurement_run_identity_invalid")
    if (![entry.candidateId, entry.taskId, entry.artifactSha256, entry.runtimeSha256, entry.deviceFingerprint].every(value => typeof value === "string" && value.length > 0 && value.length <= 256)) throw new Error("local_measurement_case_identity_missing")
    if (typeof entry.correct !== "boolean") throw new Error("local_measurement_correctness_missing")
    samples.set(entry.runId, { runId: entry.runId, candidateId: entry.candidateId, taskId: entry.taskId,
      artifactSha256: entry.artifactSha256, runtimeSha256: entry.runtimeSha256, deviceFingerprint: entry.deviceFingerprint,
      correct: entry.correct, loadState: "unknown", metrics: emptyMetrics(), requestCount: 0, failedRequests: 0 })
    for (const alias of [entry.runId, entry.traceRunId].filter((id): id is string => Boolean(id))) {
      if (aliases.has(alias) && aliases.get(alias) !== entry.runId) throw new Error("local_measurement_run_identity_invalid")
      aliases.set(alias, entry.runId)
    }
  }
  const requestOwners = new Map<string, string>()
  const planOwners = new Map<string, Set<string>>()
  const seenTerminals = new Map<string, string>()
  const received = new Map<string, Set<string>>()
  const faults = new Map<string, Set<string>>()
  const closed = new Map<string, Set<string>>()
  const note = (index: Map<string, Set<string>>, runId: string, requestId: string) => { const ids = index.get(runId) ?? new Set<string>(); ids.add(requestId); index.set(runId, ids) }
  let uncorrelatedEvents = 0
  let uncorrelatedReceipts = 0
  // Receipt/terminal lines can be delivered out of order. Join only explicit IDs.
  for (const raw of input.events) {
    const event = record(raw); if (!event) continue
    const details = record(event.details) ?? event
    const requestId = text(details.requestId), runId = aliases.get(text(details.runId) ?? "")
    const planId = text(details.planId ?? details.planVersion)
    if (planId && runId && samples.has(runId)) {
      const owners = planOwners.get(planId) ?? new Set<string>(); owners.add(runId); planOwners.set(planId, owners)
    }
    if (requestId && runId && samples.has(runId)) {
      const previous = requestOwners.get(requestId)
      if (previous && previous !== runId) throw new Error("local_measurement_request_identity_conflict")
      requestOwners.set(requestId, runId)
    }
  }
  for (const raw of input.events) {
    const event = record(raw); if (!event) continue
    const details = record(event.details) ?? event
    const requestId = text(details.requestId)
    const runId = aliases.get(text(details.runId) ?? "") ?? (requestId ? requestOwners.get(requestId) : undefined)
    const sample = runId ? samples.get(runId) : undefined
    if (!sample) { uncorrelatedEvents++; continue }
    const step = text(event.step) ?? text(event.phase) ?? ""
    const push = (metric: LocalPerformanceMetric, value: unknown) => { const n = number(value); if (n !== null) sample.metrics[metric].push(n) }
    if (step === "request.received" && requestId) note(received, sample.runId, requestId)
    if (step === "error") note(faults, sample.runId, requestId ?? "unknown-request")
    if (step === "stream.closed" && requestId) note(closed, sample.runId, requestId)
    if (step === "run.terminal_written") {
      if (sample.metrics.runTotalMs.length === 0) push("runTotalMs", details.sinceRunEnterMs)
      if (details.kind !== "run.finished") note(faults, sample.runId, "run-terminal")
    }
    if (step === "local_preparation.model_load.start" && details.cold === true) sample.loadState = "cold"
    if (step === "local_preparation.model_load.event" && details.cold === false && sample.loadState !== "cold") sample.loadState = "warm"
    if (step === "local_preparation.spawn.start") push("preSpawnMs", details.sinceRunEnterMs)
    if (step === "local_preparation.first_visible_word.event" || step === "local_preparation.first_visible_word.end") {
      if (sample.metrics.firstVisibleWordMs.length === 0) push("firstVisibleWordMs", details.sinceRunEnterMs)
    }
    if (step !== "response.completed" && step !== "response.failed" && step !== "response.cancelled") continue
    if (!requestId) { uncorrelatedEvents++; continue }
    const identity = `${runId}:${requestId}`
    const terminalSignature = JSON.stringify([step, details.elapsedMs, details.promptTokens, details.completionTokens, details.promptMs, details.promptEvaluatedTokens, details.predictedMs, details.predictedTokens, details.cachedInputTokens, details.timings, details.usage])
    const priorTerminal = seenTerminals.get(identity)
    if (priorTerminal !== undefined) {
      if (priorTerminal !== terminalSignature) throw new Error("local_measurement_terminal_conflict")
      continue
    }
    seenTerminals.set(identity, terminalSignature)
    sample.requestCount++
    if (step !== "response.completed") note(faults, sample.runId, requestId)
    const elapsed = number(details.elapsedMs)
    if (elapsed !== null) push("secondsPerStep", elapsed / 1000)
    const usage = record(details.usage)
    const timings = record(details.timings) ?? record(usage?.codevalanche)
    const promptMs = number(details.promptMs ?? timings?.promptMs ?? timings?.prompt_ms)
    const promptCount = integer(details.promptEvaluatedTokens ?? timings?.promptTokens ?? timings?.prompt_n)
    const decodeMs = number(details.predictedMs ?? timings?.predictedMs ?? timings?.predicted_ms)
    const decodeCount = integer(details.predictedTokens ?? timings?.predictedTokens ?? timings?.predicted_n)
    // Received prompt count / TTFT is NOT prefill throughput. Use executor timing pairs only.
    if (promptMs !== null && promptMs > 0 && promptCount !== null) push("prefillTokensPerSecond", promptCount * 1000 / promptMs)
    if (decodeMs !== null && decodeMs > 0 && decodeCount !== null) push("decodeTokensPerSecond", decodeCount * 1000 / decodeMs)
    const cached = integer(details.cachedInputTokens ?? record(usage?.input_tokens_details)?.cached_tokens)
    const prompt = integer(details.promptTokens ?? usage?.input_tokens)
    if (cached !== null) push("cachedInputTokens", cached)
    if (cached !== null && prompt !== null && prompt > 0 && cached <= prompt) push("cacheHitFraction", cached / prompt)
  }
  for (const sample of samples.values()) {
    const incomplete = new Set(faults.get(sample.runId) ?? [])
    for (const id of [...(received.get(sample.runId) ?? []), ...(closed.get(sample.runId) ?? [])]) {
      if (!seenTerminals.has(`${sample.runId}:${id}`)) incomplete.add(id)
    }
    sample.failedRequests = incomplete.size
    if (sample.metrics.secondsPerStep.length) sample.metrics.totalInferenceMs.push(sample.metrics.secondsPerStep.reduce((total, seconds) => total + seconds * 1000, 0))
  }
  for (const raw of input.receipts ?? []) {
    const receipt = record(raw); if (!receipt) continue
    const rawRunId = text(receipt.runId), planId = text(receipt.planId)
    const explicitRunId = rawRunId ? aliases.get(rawRunId) : undefined
    if (!planId || (rawRunId && !explicitRunId)) { uncorrelatedReceipts++; continue }
    const possibleOwners = [...(planOwners.get(planId) ?? [])]
    // A plan identifies settings, not one load. Never assign an anonymous
    // receipt to multiple runs that happen to use the same plan.
    const owners = explicitRunId ? [explicitRunId] : possibleOwners.length === 1 ? possibleOwners : []
    if (!owners.length) { uncorrelatedReceipts++; continue }
    for (const runId of owners) {
      const sample = samples.get(runId)
      if (!sample) { uncorrelatedReceipts++; continue }
      if ((receipt.artifactSha256 !== undefined && receipt.artifactSha256 !== sample.artifactSha256)
        || (receipt.runtimeDescriptorSha256 !== undefined && receipt.runtimeDescriptorSha256 !== sample.runtimeSha256)) { uncorrelatedReceipts++; continue }
      // Planned/accepted charges are not measured peaks. Missing observations stay missing.
      const observed = record(receipt.observed), memory = record(observed?.memory)
      const ram = integer(memory?.peakRamBytes), device = integer(memory?.peakDeviceBytes)
      if (ram !== null) sample.metrics.peakRamBytes = [Math.max(ram, ...sample.metrics.peakRamBytes)]
      if (device !== null) sample.metrics.peakDeviceBytes = [Math.max(device, ...sample.metrics.peakDeviceBytes)]
    }
  }
  return { samples: [...samples.values()], uncorrelatedEvents, uncorrelatedReceipts }
}

export function summarizeLocalPerformance(samples: readonly LocalPerformanceSample[]) {
  const groups = new Map<string, LocalPerformanceSample[]>()
  for (const sample of samples) {
    const key = JSON.stringify([sample.candidateId, sample.taskId, sample.artifactSha256, sample.runtimeSha256, sample.deviceFingerprint, sample.loadState])
    const group = groups.get(key) ?? []; group.push(sample); groups.set(key, group)
  }
  return [...groups.entries()].toSorted(([a], [b]) => a.localeCompare(b)).map(([, group]) => ({
    candidateId: group[0].candidateId, taskId: group[0].taskId, artifactSha256: group[0].artifactSha256,
    runtimeSha256: group[0].runtimeSha256, deviceFingerprint: group[0].deviceFingerprint, loadState: group[0].loadState,
    runCount: group.length, correct: group.every(sample => sample.correct && sample.failedRequests === 0),
    metrics: Object.fromEntries(LOCAL_PERFORMANCE_METRICS.map(metric => [metric, summarizeLocalMetric(group.flatMap(sample => sample.metrics[metric]))])) as Record<LocalPerformanceMetric, MetricSummary>,
  }))
}

/** Measurement recommendation only. Host admission and reviewed qualification remain mandatory. */
export function compareLocalPerformance(input: {
  baselineId: string
  candidateId: string
  samples: readonly LocalPerformanceSample[]
  objective: "preSpawnMs" | "firstVisibleWordMs" | "secondsPerStep"
}): { verdict: "faster" | "not_faster" | "insufficient_evidence"; reason: string; productionLaunchAuthorized: false } {
  const refuse = (reason: string) => ({ verdict: "insufficient_evidence" as const, reason, productionLaunchAuthorized: false as const })
  if (input.baselineId === input.candidateId) return refuse("same_candidate")
  const relevant = input.samples.filter(sample => sample.candidateId === input.baselineId || sample.candidateId === input.candidateId)
  if (relevant.some(sample => !sample.correct || sample.failedRequests > 0)) return refuse("correctness_not_proven")
  if (relevant.some(sample => sample.loadState === "unknown")) return refuse("load_state_unknown")
  if (relevant.some(sample => sample.metrics[input.objective].length === 0)) return refuse("objective_not_measured")
  if (relevant.some(sample => sample.metrics.runTotalMs.length === 0)) return refuse("task_completion_not_measured")
  const groups = summarizeLocalPerformance(relevant)
  const key = (group: typeof groups[number]) => JSON.stringify([group.taskId, group.artifactSha256, group.runtimeSha256, group.deviceFingerprint, group.loadState])
  const baseline = new Map(groups.filter(group => group.candidateId === input.baselineId).map(group => [key(group), group]))
  const candidates = groups.filter(group => group.candidateId === input.candidateId)
  if (!baseline.size || candidates.length !== baseline.size) return refuse("unmatched_comparison_cases")
  let strictImprovement = false
  for (const candidate of candidates) {
    const control = baseline.get(key(candidate))
    if (!control) return refuse("unmatched_comparison_cases")
    const before = control.metrics[input.objective], after = candidate.metrics[input.objective]
    if (before.median === null || after.median === null || before.p95 === null || after.p95 === null) return refuse("objective_not_measured")
    // No pooling across devices/tasks or cold/warm runs can hide a regression.
    if (after.median > before.median || after.p95 > before.p95) return { verdict: "not_faster", reason: "paired_case_regressed", productionLaunchAuthorized: false }
    const taskBefore = control.metrics.runTotalMs, taskAfter = candidate.metrics.runTotalMs
    if (taskAfter.median! > taskBefore.median! || taskAfter.p95! > taskBefore.p95!) return { verdict: "not_faster", reason: "paired_task_regressed", productionLaunchAuthorized: false }
    strictImprovement ||= after.median < before.median
  }
  return { verdict: strictImprovement ? "faster" : "not_faster", reason: strictImprovement ? "paired_measurements_improved" : "no_measured_improvement", productionLaunchAuthorized: false }
}
