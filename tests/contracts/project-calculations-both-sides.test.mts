import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { artifactKind } from "../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { parseCodevalancheWorkspaceCoordinationActivitySummary } from "../../lib/codevalanche/workspace/workspaceAgentCoordinationRecovery.ts"
import { isCodevalanchePreviewInspectorFrameMessage } from "../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import {
  getCodevalancheWorkspaceProjectFileKind,
  getCodevalancheWorkspaceProjectFileKindLabel,
} from "../../lib/codevalanche/workspace/workspaceProjectIntelligence.ts"

// Rust runs the same file: tools.rs, coordination.rs, studio_panels.rs, artifacts_tests.rs and inspector.rs.
const cases = JSON.parse(readFileSync(new URL("../fixtures/both-sides/projects.json", import.meta.url), "utf8"))

test("a file has the kind the engine gives it", () => {
  for (const [path, kind, label] of cases.fileKinds) {
    const found = getCodevalancheWorkspaceProjectFileKind(path)
    assert.deepEqual([path, found, getCodevalancheWorkspaceProjectFileKindLabel(found)], [path, kind, label])
  }
})

test("a result has the kind the engine gives it", () => {
  for (const [path, kind] of cases.artifactKinds) assert.deepEqual([path, artifactKind(path)], [path, kind])
})

test("the Studio accepts the page messages the browser window lets through", () => {
  for (const [frame, passes] of cases.inspectorFrames) {
    const message = { ...frame, __codevalanchev2PreviewInspector: true }
    assert.equal(isCodevalanchePreviewInspectorFrameMessage(message), passes, JSON.stringify(frame))
  }
})

test("the paths and the draft are found in the sentence the engine writes", () => {
  for (const { summary, relevantPaths, promptPreview } of cases.coordinationSummaries) {
    const read = parseCodevalancheWorkspaceCoordinationActivitySummary(summary)
    assert.deepEqual(read, { relevantPaths, primaryPath: relevantPaths[0] ?? null, promptPreview })
  }
})
