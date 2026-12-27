import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  buildCodevalancheStudioStartProvenance,
  hasCodevalancheStudioStartProvenance,
} from "../../app/studio/_components/start/codevalancheStudioStartProvenance.ts"
import { buildWorkspacePromptTemplateProjectIntake } from "../../lib/codevalanche/workspace/workspaceProjectIntake.ts"

// Which sources a project was started from, in which role, and which one owns
// each axis. Rust answers the same cases in browser-bootstrap/src/provenance_tests.rs.
type Workspace = Parameters<typeof buildWorkspacePromptTemplateProjectIntake>[0]["workspace"]
const cases = JSON.parse(
  readFileSync(new URL("../fixtures/contracts/start-provenance-shared-cases.json", import.meta.url), "utf8"),
) as { name: string; workspace: Partial<Workspace> & Pick<Workspace, "id" | "name">; expected: unknown }[]

for (const { name, workspace: given, expected } of cases) {
  test(`start provenance: ${name}`, () => {
    const workspace: Workspace = {
      templateId: null, brief: null, fidelityMode: "close", primarySource: "src_prompt",
      selectedDemoReference: null, imageReference: null, figmaReference: null, ...given,
    }
    const provenance = hasCodevalancheStudioStartProvenance(workspace)
      ? buildCodevalancheStudioStartProvenance({
          intake: buildWorkspacePromptTemplateProjectIntake({ workspace, prompt: workspace.brief }),
          intent: workspace.brief ?? "",
        })
      : null
    assert.deepEqual(provenance, expected)
  })
}
