import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const studioClient = readFileSync(new URL("../../lib/agent/codevalancheAgentStudioClient.ts", import.meta.url), "utf8")

test("the Studio run history signature uses its public alias of the normalized protocol result", () => {
  assert.match(studioClient, /type CodevalancheAgentRunHistoryResponse as CodevalancheAgentStudioRunHistoryResult,\s*\} from "\.\/codevalancheAgentProtocolClient\.ts"/)
  assert.match(studioClient, /export type \{\s*CodevalancheAgentStudioRunHistoryResult\s*\}/)
  assert.match(studioClient, /fetchCodevalancheAgentStudioRunHistory\([\s\S]*?\): Promise<CodevalancheAgentStudioRunHistoryResult>/)
})

test("Studio run history takes the shared protocol options without exposing its capability filter", () => {
  assert.match(studioClient, /fetchCodevalancheAgentStudioRunHistory\(\s*input: Pick<CodevalancheAgentRunHistoryRequest, "workspaceRoot" \| "fetchImpl"> = \{\},/)
})
