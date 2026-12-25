import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheStudioAgentCopySource } from "../../app/studio/_components/codevalancheStudioAgentCopySource.ts"

// Tour of the built app, 23 Dec 2026: every agent's window kept a three-line row above its composer,
// A shortened path to a managed workspace still belongs in the source line.
const source = {
  mode: "commit" as const, repository: "/home/me/.creator-desktop/.creator-workspaces/local-dev/cws_" + crypto.randomUUID().slice(0, 8),
  branch: "main", commit: "e32840a5ac89f00d", hasLocalChanges: false,
}

test("a plain copy of the last commit takes no row", () => {
  assert.equal(codevalancheStudioAgentCopySource(source), null)
  assert.equal(codevalancheStudioAgentCopySource(undefined), null)
})

test("local changes and skipped links are said, with the branch and no path or commit id", () => {
  const changed = codevalancheStudioAgentCopySource({ ...source, hasLocalChanges: true })
  assert.deepEqual(changed && { label: changed.label, branch: changed.branch, detail: changed.detail },
    { label: "studio.coordinator.copySource.commit", branch: "main", detail: "studio.diffStats.title.local" })
  assert.equal(changed?.full, `${source.repository} · main · e32840a5ac89`, "the tooltip still has the exact place")
  const linked = codevalancheStudioAgentCopySource({ ...source, branch: null, skippedLinks: { count: 1, paths: ["node_modules"] } })
  assert.equal(linked?.branch, null)
  assert.equal(linked?.skippedLinks?.count, 1)
})
