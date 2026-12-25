import assert from "node:assert/strict"
import test from "node:test"
import { artifactAgentLabel } from "../../app/studio/_components/codevalancheStudioArtifactTargets.ts"
import {
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests, beginCodevalancheDesktopModelsAuthorityRead, publishCodevalancheDesktopModelsAuthorityRead,
} from "../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"

const connection = "cvconn_e4e14626-122c-4f0a-9b7e-0123456789ab"

test("a page made with Automatic names its provider, never the connection's internal id", t => {
  t.after(__resetCodevalancheDesktopModelsAuthoritySnapshotForTests)
  __resetCodevalancheDesktopModelsAuthoritySnapshotForTests()
  assert.equal(artifactAgentLabel(connection), undefined, "a connection that is not known here names nobody")
  publishCodevalancheDesktopModelsAuthorityRead({ readSeq: beginCodevalancheDesktopModelsAuthorityRead(), answer: { models: [] },
    generation: null, fallbackReason: null, answerError: null, presentation: {
    models: [], configuredConnectionInventory: { entries: [{ connectionId: connection, driverId: "anthropic-cli" }] },
  } } as any)
  assert.equal(artifactAgentLabel(connection), "Claude")
  assert.equal(artifactAgentLabel("codex"), "codex")
})
