import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import {
  isCodevalancheAcpEnvelope, isCodevalancheAcpResult,
  isCodevalancheAcpPermission, isCodevalancheAcpPermissionOption, isCodevalancheAcpUpdate,
} from "../lib/desktop/acpProtocolValidation.ts"

export function checkAcpProtocolCorpus() {
  const root = new URL("../", import.meta.url)
  const corpus = JSON.parse(readFileSync(new URL("tests/_fixtures/acp-protocol/corpus.json", root), "utf8"))
  assert.equal(corpus.version, 1)
  assert.equal(corpus.evidenceLevel, "existing_synthetic_fixtures")
  assert.deepEqual(corpus.capturedProviderVersions, [])
  const methods = new Set<string>()
  for (const entry of corpus.cases) {
    const sourcePath = corpus.sources[entry.source]
    assert.ok(sourcePath && entry.anchor, `${entry.name}: source provenance required`)
    const source = readFileSync(new URL(sourcePath, root), "utf8").replaceAll("\r\n", "\n")
    assert.ok(source.includes(entry.anchor), `${entry.name}: existing fixture anchor changed`)
    if (entry.method) {
      methods.add(entry.method)
      assert.ok(isCodevalancheAcpResult(entry.method, entry.result), entry.name)
      assert.ok(isCodevalancheAcpEnvelope({ jsonrpc: "2.0", id: 1, result: entry.result }), entry.name)
    } else {
      assert.ok(isCodevalancheAcpEnvelope(entry.frame), entry.name)
      if (entry.frame.method) methods.add(entry.frame.method)
      if (entry.frame.method === "session/update") assert.ok(isCodevalancheAcpUpdate(entry.frame.params), entry.name)
      if (entry.frame.method === "session/request_permission") {
        assert.ok(isCodevalancheAcpPermission(entry.frame.params), entry.name)
        for (const option of entry.frame.params.options) assert.ok(isCodevalancheAcpPermissionOption(option), entry.name)
      }
    }
  }
  assert.deepEqual([...methods].sort(), [
    "authenticate", "initialize", "session/load", "session/new", "session/prompt",
    "session/request_permission", "session/update", "terminal/create",
  ])
  return { cases: corpus.cases.length, evidenceLevel: corpus.evidenceLevel, capturedProviderVersions: [] }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  assert.ok(process.argv.length === 2 || process.argv[2] === "--check")
  console.log(JSON.stringify(checkAcpProtocolCorpus()))
}
