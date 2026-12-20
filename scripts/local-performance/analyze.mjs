// Offline operator tool. Reads supplied sanitized fixtures/spans; never launches a model.
import { readFile, stat } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { readLocalPerformanceMeasurements, summarizeLocalPerformance, compareLocalPerformance } from "../../lib/desktop/local-models/codevalancheLocalPerformanceMeasurements.ts"
import { buildLocalPerformanceCandidates } from "../../lib/desktop/local-models/codevalancheLocalPerformanceCandidates.ts"

async function readDocument(file, jsonl = false) {
  if ((await stat(file)).size > 64 * 1024 * 1024) throw new Error("local_performance_input_too_large")
  const text = await readFile(file, "utf8")
  try {
    return jsonl ? text.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)) : JSON.parse(text)
  } catch { throw new Error("local_performance_json_invalid") }
}

export async function runLocalPerformanceAnalysis(args) {
  const mode = args[0]
  if (mode === "candidates" && args.length === 2) {
    const input = await readDocument(args[1])
    return { format: "codevalanche-local-performance-candidates/v1", candidates: buildLocalPerformanceCandidates(input.facts, input.baseline) }
  }
  if (mode !== "measure" || args.length < 3) throw new Error("usage: analyze.mjs candidates <facts-and-baseline.json> | measure <manifest.json> <events.jsonl> [receipts.jsonl]")
  if (args.length > 4) throw new Error("local_performance_arguments_invalid")
  const manifest = await readDocument(args[1])
  const events = await readDocument(args[2], true)
  const receipts = args[3] ? await readDocument(args[3], true) : []
  const measurements = readLocalPerformanceMeasurements({ cases: manifest.cases, events, receipts })
  return {
    format: "codevalanche-local-performance-report/v1",
    metricDefinitions: { secondsPerStep: "inference request duration; tool execution excluded", firstVisibleWordMs: "run entry to first nonblank assistant text; reasoning/tool output excluded", prefillTokensPerSecond: "executor evaluated prompt tokens / executor prompt time", memory: "observed peaks only; planned charges excluded", p95: "nearest rank; cold/warm/unknown grouped separately" },
    groups: summarizeLocalPerformance(measurements.samples), uncorrelatedEvents: measurements.uncorrelatedEvents, uncorrelatedReceipts: measurements.uncorrelatedReceipts,
    comparison: manifest.comparison ? compareLocalPerformance({ ...manifest.comparison, samples: measurements.samples }) : null,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLocalPerformanceAnalysis(process.argv.slice(2)).then(result => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)).catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : "local_performance_analysis_failed"}\n`)
    process.exitCode = 1
  })
}
