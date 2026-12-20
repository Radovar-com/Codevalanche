/** Only these codes cross the prediction boundary; conversation text stays in the renderer. */
const PREDICTION_ACTIONS = ["fix_tests", "run_tests", "commit", "review"] as const
export type PredictionAction = typeof PREDICTION_ACTIONS[number]
export type PredictionFacts = { tests: "failed" | "passed" | "unknown"; changed: boolean; failed: boolean }
export const PREDICTION_BUDGET_MS = 299
export function isPredictionAction(value: unknown): value is PredictionAction {
  return PREDICTION_ACTIONS.some(action => action === value)
}
export function predictionRule(facts: PredictionFacts): PredictionAction {
  if (facts.tests === "failed") return "fix_tests"
  if (facts.failed) return "review"
  if (facts.changed) return facts.tests === "passed" ? "commit" : "run_tests"
  return "review"
}
export function predictionFacts(result: string, changed: boolean, failed = false): PredictionFacts {
  const text = result.slice(-12000)
  const failureText = text.replace(/\b(?:no|0)\s+(?:tests?\s+)?(?:failed|failing)\b|\btests?\s+failed\s*:\s*0\b/gi, "")
  const hasFailures = /\b[1-9]\d*\s+(?:tests?\s+)?failed\b|\btests?\s+(?:failed|failing)\b|\bteste\s+picate\s*:\s*[1-9]/i.test(failureText)
  const passed = /^(?:tests?\s*:\s*)?(?:0\s+(?:tests?\s+)?failed|tests?\s+failed\s*:\s*0)[,;·/|\s]+[1-9]\d*\s+passed[.!\s]*$/im.test(text)
    || /^(?:tests?\s*:\s*)?[1-9]\d*\s+passed[,;·/|\s]+0\s+(?:tests?\s+)?failed[.!\s]*$/im.test(text)
  return { tests: hasFailures ? "failed" : passed ? "passed" : "unknown", changed, failed }
}
export async function resolvePrediction(facts: PredictionFacts, options: {
  enabled: boolean; installed: boolean; signal?: AbortSignal; budgetMs?: number
  predict: (signal: AbortSignal) => Promise<unknown>
}): Promise<PredictionAction | null> {
  if (!options.enabled || !options.installed || options.signal?.aborted) return null
  const start = performance.now()
  const budget = Math.min(options.budgetMs ?? PREDICTION_BUDGET_MS, PREDICTION_BUDGET_MS)
  const controller = new AbortController()
  const abort = () => controller.abort()
  options.signal?.addEventListener("abort", abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<null>(resolve => {
    controller.signal.addEventListener("abort", () => resolve(null), { once: true })
    timer = setTimeout(() => controller.abort(), Math.max(0, budget))
  })
  try {
    const value = await Promise.race([Promise.resolve().then(() => options.predict(controller.signal)).catch(() => null), expired])
    if (controller.signal.aborted || performance.now() - start >= budget) return null
    if (value === "commit" && (facts.tests !== "passed" || !facts.changed || facts.failed)) return predictionRule(facts)
    return isPredictionAction(value) ? value : predictionRule(facts)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", abort)
    controller.abort()
  }
}
