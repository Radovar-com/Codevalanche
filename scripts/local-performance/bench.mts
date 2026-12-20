import { performance } from "node:perf_hooks"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { cpus, platform, arch } from "node:os"
import { pathToFileURL } from "node:url"
import { parseCodevalancheDesktopLocalAiStreamingResponse } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts"
import { summarizeLocalMetric } from "../../lib/desktop/local-models/codevalancheLocalPerformanceMeasurements.ts"
import { FAKE_ANSWER, FAKE_DELAYS, startFakeLocalEngine } from "./fake-engine.mts"

type ResponseMeasurement = {
  correct: boolean; firstWordMs: number | null; totalMs: number; outputWords: number
  wordsPerSecond: number | null; decodeWordsPerSecond: number | null
  promptTokens: number | null; cachedTokens: number | null; evaluatedTokens: number | null
  reevaluatedFraction: number | null; promptMs: number | null; predictedMs: number | null
}
export type BenchSample = ResponseMeasurement & {
  scenario: string; repetition: number; turn: number; loadMs: number | null; foregroundLoadMs: number | null
}
const countWords = (text: string) => text.trim().match(/\S+/gu)?.length ?? 0
const nonnegative = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null

/** Observe wire timing fields without replacing the production stream parser. */
export async function measureLocalResponse(response: Response, started: number, expectedText?: string): Promise<ResponseMeasurement> {
  let firstWordMs: number | null = null, lastWordMs: number | null = null, visible = ""
  let promptTokens: number | null = null, cachedTokens: number | null = null, evaluatedTokens: number | null = null
  let promptMs: number | null = null, predictedMs: number | null = null
  let pending = ""
  const decoder = new TextDecoder()
  const observeLine = (line: string) => {
    if (!line.startsWith("data:")) return
    try {
      const frame = JSON.parse(line.slice(5).trim())
      promptTokens = nonnegative(frame.usage?.prompt_tokens) ?? promptTokens
      cachedTokens = nonnegative(frame.usage?.prompt_tokens_details?.cached_tokens) ?? cachedTokens
      evaluatedTokens = nonnegative(frame.timings?.prompt_n) ?? evaluatedTokens
      promptMs = nonnegative(frame.timings?.prompt_ms) ?? promptMs
      predictedMs = nonnegative(frame.timings?.predicted_ms) ?? predictedMs
    } catch { /* The production parser decides whether a frame is malformed. */ }
  }
  const body = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      const lines = pending.split(/\r?\n/u)
      pending = lines.pop() ?? ""
      if (pending.length > 1_048_576) throw new Error("bench_frame_too_large")
      for (const line of lines) observeLine(line)
      controller.enqueue(chunk)
    },
    flush() { observeLine(pending + decoder.decode()) },
  }))
  const result = await parseCodevalancheDesktopLocalAiStreamingResponse({ body }, "llama-server", "benchmark", false, () => null, delta => {
    if (!delta.text) return
    visible += delta.text
    if (/\S/u.test(visible)) {
      const elapsed = performance.now() - started
      firstWordMs ??= elapsed
      lastWordMs = elapsed
    }
  }, 30_000, 30_000)
  const totalMs = performance.now() - started
  const outputWords = countWords(visible)
  const correct = response.ok && result?.ok === true && (expectedText === undefined || visible.trim() === expectedText)
  // E2E rate includes load, prefill and transport tail; decode rate excludes them.
  const wordsPerSecond = correct && outputWords > 0 && totalMs > 0 ? outputWords * 1000 / totalMs : null
  const decodeWordsPerSecond = correct && outputWords > 1 && firstWordMs !== null && lastWordMs! > firstWordMs
    ? (outputWords - 1) * 1000 / (lastWordMs! - firstWordMs) : null
  if (cachedTokens === null && promptTokens !== null && evaluatedTokens !== null && evaluatedTokens <= promptTokens) cachedTokens = promptTokens - evaluatedTokens
  return { correct, firstWordMs, totalMs, outputWords, wordsPerSecond, decodeWordsPerSecond, promptTokens, cachedTokens, evaluatedTokens,
    reevaluatedFraction: promptTokens !== null && promptTokens > 0 && evaluatedTokens !== null ? evaluatedTokens / promptTokens : null, promptMs, predictedMs }
}

const SYSTEM = "Keep the task evidence and return a concise answer. ".repeat(80)
const TOOLS = [{ type: "function", function: { name: "read_file", description: "Read a file without changing it.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }]
const SCENARIOS = ["stable-cache", "no-cache", "volatile-prefix", "prewarm"] as const
function requestBody(model: string, scenario: string, turn: number) {
  const history: Array<{ role: string; content: string }> = []
  for (let prior = 1; prior < turn; prior++) history.push({ role: "user", content: `Task step ${prior}.` }, { role: "assistant", content: FAKE_ANSWER })
  return { model, stream: true, stream_options: { include_usage: true }, temperature: 0, seed: 90, max_tokens: 64,
    cache_prompt: scenario !== "no-cache", tools: TOOLS,
    messages: [{ role: "system", content: (scenario === "volatile-prefix" ? `Turn ${turn}. ` : "") + SYSTEM }, ...history, { role: "user", content: `Task step ${turn}.` }] }
}
async function measureTurn(baseUrl: string, model: string, scenario: string, turn: number, repetition: number, real = false): Promise<BenchSample> {
  const started = performance.now()
  const response = await fetch(`${baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(requestBody(model, scenario, turn)), signal: AbortSignal.timeout(30_000) })
  const loadHeader = response.headers.get("x-bench-load-ms")
  const loadMs = loadHeader === null ? null : nonnegative(Number(loadHeader))
  return { ...await measureLocalResponse(response, started, real ? undefined : FAKE_ANSWER), scenario, repetition, turn, loadMs, foregroundLoadMs: loadMs }
}
const metricNames = ["firstWordMs", "totalMs", "wordsPerSecond", "decodeWordsPerSecond", "loadMs", "foregroundLoadMs", "evaluatedTokens", "cachedTokens", "reevaluatedFraction"] as const
export async function runLocalBench(options: { repetitions?: number; delayScale?: number; realUrl?: string; realModel?: string } = {}) {
  const repetitions = options.repetitions ?? 5, delayScale = options.delayScale ?? 1
  if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 100 || !Number.isFinite(delayScale) || delayScale <= 0 || delayScale > 10) throw new Error("bench_options_invalid")
  if (Boolean(options.realUrl) !== Boolean(options.realModel)) throw new Error("bench_real_url_and_model_required")
  if (options.realUrl) {
    const url = new URL(options.realUrl)
    if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("bench_real_loopback_required")
  }
  const hash = async (relative: string) => createHash("sha256").update(await readFile(new URL(relative, import.meta.url))).digest("hex")
  const provenance = { node: process.version, platform: platform(), arch: arch(), logicalCpuCount: cpus().length,
    streamingSha256: await hash("../../lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts"),
    fakeEngineSha256: await hash("./fake-engine.mts"), benchSha256: await hash("./bench.mts") }
  const samples: BenchSample[] = []
  for (let repetition = 1; repetition <= repetitions; repetition++) {
    // Rotate order; every scenario starts with an empty model and prompt cache.
    for (let index = 0; index < SCENARIOS.length; index++) {
      const scenario = SCENARIOS[(index + repetition - 1) % SCENARIOS.length]
      const engine = await startFakeLocalEngine(delayScale)
      try {
        let prewarmLoadMs = 0
        if (scenario === "prewarm") {
          const response = await fetch(`${engine.baseUrl}/prewarm`, { method: "POST", signal: AbortSignal.timeout(30_000) })
          prewarmLoadMs = (await response.json()).loadMs
        }
        for (let turn = 1; turn <= 3; turn++) {
          const sample = await measureTurn(engine.baseUrl, "fake", scenario, turn, repetition)
          if (scenario === "prewarm" && turn === 1) sample.loadMs = prewarmLoadMs
          samples.push(sample)
        }
      } finally { await engine.close() }
    }
  }
  const real: { status: "NERULAT" | "RULAT"; reason: string; samples: BenchSample[] } = { status: "NERULAT", reason: "No local real-model endpoint supplied; no model downloaded or hardware speed inferred.", samples: [] }
  if (options.realUrl && options.realModel) {
    real.status = "RULAT"
    real.reason = "Existing server; load time and cache state unknown. Nonblank output is transport success, not semantic correctness."
    for (let repetition = 1; repetition <= repetitions; repetition++) for (let turn = 1; turn <= 3; turn++) {
      real.samples.push(await measureTurn(options.realUrl.replace(/\/$/u, ""), options.realModel, "stable-cache", turn, repetition, true))
    }
  }
  const groups = SCENARIOS.flatMap(scenario => [1, 2, 3].map(turn => {
    const group = samples.filter(sample => sample.scenario === scenario && sample.turn === turn)
    return { scenario, turn, correct: group.every(sample => sample.correct), metrics: Object.fromEntries(metricNames.map(metric => [metric, summarizeLocalMetric(group.flatMap(sample => sample[metric] === null ? [] : [sample[metric]!]))])) }
  }))
  return { format: "codevalanche-local-bench/v1", engine: "fake-engine", repetitions, delayScale, delays: FAKE_DELAYS, provenance,
    definitions: { clock: "performance.now monotonic, milliseconds", firstWordMs: "request start to first nonblank visible answer fragment; reasoning excluded", wordsPerSecond: "visible whitespace-delimited words / end-to-end seconds", decodeWordsPerSecond: "(visible words - 1) / seconds between first and last visible fragments", tokens: "FAKE lexical tokens, not a real model tokenizer; real endpoint reports its own counts", loadMs: "observed fake model load, including prewarm outside the request; real unavailable stays null", reevaluatedFraction: "executor evaluated prompt tokens / full prompt tokens", hardware: "No fake speed qualifies batch/threads/flash-attn/mmap or production launch." },
    groups, samples, real }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const options: { repetitions?: number; realUrl?: string; realModel?: string } = {}
  for (let index = 0; index < args.length; index += 2) {
    const [key, value] = args.slice(index, index + 2)
    if (!value) throw new Error("bench_argument_value_missing")
    if (key === "--repetitions") options.repetitions = Number(value)
    else if (key === "--real-url") options.realUrl = value
    else if (key === "--real-model") options.realModel = value
    else throw new Error("bench_argument_unknown")
  }
  runLocalBench(options).then(report => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (report.samples.some(sample => !sample.correct) || report.real.samples.some(sample => !sample.correct)) process.exitCode = 1
  }).catch(() => { process.stderr.write("local_bench_failed\n"); process.exitCode = 1 })
}
