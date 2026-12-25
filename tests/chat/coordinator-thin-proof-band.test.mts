import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { buildSync } from "esbuild"
import type { ProjectsOverviewTask } from "../../lib/projects/codevalancheProjectsView.ts"

const compiled = buildSync({
  stdin: { contents: 'export { codevalancheStudioAgentBand } from "../../app/studio/_components/CodevalancheStudioAgentBands.tsx"', resolveDir: import.meta.dirname },
  bundle: true, platform: "node", packages: "external", format: "cjs", write: false, jsx: "automatic", loader: { ".png": "empty", ".svg": "empty" },
}).outputFiles[0]!.text
const loaded = { exports: {} }
new Function("require", "module", "exports", compiled)(createRequire(import.meta.url), loaded, loaded.exports)
const { codevalancheStudioAgentBand } = loaded.exports as {
  codevalancheStudioAgentBand: (task: ProjectsOverviewTask | undefined, missionClosed: boolean) => string | null
}

const task = (group: string, ownerNeed: string | null) => ({
  state: "done_not_verified", check: { outcome: "unable" }, ownerStatus: { group, ownerNeed },
}) as unknown as ProjectsOverviewTask

test("work the Coordinator accepted asks nothing in the agent's window, even when its proof reads thin today", () => {
  assert.equal(codevalancheStudioAgentBand(task("can_close", null), false), null)
})

test("work the Coordinator could not check still asks the owner", () => {
  assert.equal(codevalancheStudioAgentBand(task("needs_owner", "accept_or_send_back"), false), "unverified")
})
