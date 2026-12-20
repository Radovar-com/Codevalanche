import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"

export type ProviderCorpusEntry = { source: string; line: number; kind: "claude_stream_json" | "codex_test_frame" | "vendor_schema" | "facade_http_request"; value: unknown }
export function readProviderWireCorpus(): ProviderCorpusEntry[] {
  const entries: ProviderCorpusEntry[] = []
  const fixtures = "tests/_fixtures"
  for (const directory of readdirSync(fixtures).filter((name) => /^claude-.*-real-frames$/u.test(name)).sort()) {
    for (const file of readdirSync(`${fixtures}/${directory}`).filter((name) => name.endsWith(".jsonl")).sort()) {
      const source = `${fixtures}/${directory}/${file}`
      readFileSync(source, "utf8").split(/\r?\n/u).forEach((line, index) => {
        if (line.trim()) entries.push({ source, line: index + 1, kind: "claude_stream_json", value: JSON.parse(line) })
      })
    }
  }
  const captured = "tests/fixtures/local-engine-facade/captured"
  for (const file of readdirSync(captured).filter((name) => name.endsWith(".json")).sort()) {
    entries.push({ source: `${captured}/${file}`, line: 1, kind: "facade_http_request", value: JSON.parse(readFileSync(`${captured}/${file}`, "utf8")) })
  }
  for (const directory of ["codex-wire-0.156.1", "codex-runtime-compaction-0.160.0"]) {
    for (const file of readdirSync(`${fixtures}/${directory}`).filter((name) => name.endsWith(".json") && name !== "PROVENANCE.json").sort()) {
      entries.push({ source: `${fixtures}/${directory}/${file}`, line: 1, kind: "vendor_schema", value: JSON.parse(readFileSync(`${fixtures}/${directory}/${file}`, "utf8")) })
    }
  }
  // These literal frames retain their source lines and the SHA-256 of the
  // original test child. Pin the extracted bytes independently of that origin.
  const samples = readFileSync("tests/fixtures/provider-wire-frames.jsonl", "utf8").replaceAll("\r\n", "\n")
  if (createHash("sha256").update(samples).digest("hex") !== "469d11b3b9989002a4d60e48a70b09eb8d2ab3ae079bd12132da0dffefd92284") {
    throw new Error("The archived Codex protocol samples changed")
  }
  for (const line of samples.trimEnd().split("\n")) entries.push(JSON.parse(line))
  return entries
}

export function providerCorpusManifest(entries: ProviderCorpusEntry[]) {
  return {
    format: "codevalanche.provider-wire-corpus@1",
    limitations: ["Claude stream and facade request fixtures are synthetic.", "Codex literal test-child frames are source-level fixtures, not captured app-server sessions.", "Codex vendor schemas and facade HTTP requests validate JSON preservation only, not native frame compatibility.", "Future vendor envelopes are preserved but not counted as known protocol shapes.", "Dynamic Codex send expressions are not evaluated or counted as covered.", "Existing Claude and Codex ingress paths have no message-size or dynamic-content ceiling; adapters preserve that behavior. JSON domain and identifier limits are validated, not resource-budget qualification."],
    sources: [...new Set(entries.map((entry) => entry.source))].sort().map((source) => ({ source, sha256: source === "tests/codevalanche-desktop-codex-cli-provider.test.mts"
      ? "7c0f00fc026ff1ea484bd3c23be4a1d66add24d8b50ee01c3c405958965194a0"
      : createHash("sha256").update(readFileSync(path.resolve(source))).digest("hex"), entries: entries.filter((entry) => entry.source === source).map(({ line, kind }) => ({ line, kind })) })),
  }
}
