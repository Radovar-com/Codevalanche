import assert from "node:assert/strict"
import { AGENT_CHAT_CONTAINER_OWNERS } from "../helpers/agentChatContainerSources.mts"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import postcss from "postcss"
import { readCodevalancheStudioShellSource } from "../helpers/readCodevalancheStudioShellSource.mts"

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, "../..")

async function readRepoFile(relativePath: string) {
  return readFile(path.join(REPO_ROOT, relativePath), "utf8")
}

// Owner, 14 Oct 2026: the side panel became panes beside the conversation, as
// in Claude's desktop app. The conversation is no longer a grid column the
// panel squeezes: the region sits beside its rounded container, every edge
// that resizes is a keyboard-reachable separator, a narrow window shows the
// panes as a drawer over the conversation, and reduced motion stops the
// layout's transitions.
test("side panel uses an accessible reduced-motion-aware compactable rail", async () => {
  const shellSource = readCodevalancheStudioShellSource()
  const containerSource = (await Promise.all(AGENT_CHAT_CONTAINER_OWNERS.map(readRepoFile))).join("\n")
  const workspaceSource = await readRepoFile("app/studio/_components/CodevalancheStudioPaneWorkspace.tsx")
  const hostSource = await readRepoFile("app/studio/_components/CodevalancheStudioPaneHost.tsx")
  const motionSource = await readRepoFile("app/motion.css")

  assert.match(shellSource, /<CodevalancheStudioPaneWorkspace/)
  assert.match(shellSource, /sidePanelOpen=\{panes\.anyOpen\}/)
  assert.match(shellSource, /sidePanelExpanded=\{panes\.layout\.maximized !== null\}/)
  assert.doesNotMatch(containerSource, /gridTemplateColumns|cv-studio-panel-columns|handleChatResizePointerDown/)
  assert.doesNotMatch(motionSource, /cv-studio-panel-columns|cv-studio-panel-rows/)

  const reducedSelectors = new Set<string>()
  postcss.parse(motionSource).walkAtRules("media", (media) => {
    if (media.params !== "(prefers-reduced-motion: reduce)") return
    media.walkRules((rule) => {
      if (rule.nodes.some((node) => node.type === "decl" && node.prop === "transition" && node.value === "none")) {
        for (const selector of rule.selectors) reducedSelectors.add(selector)
      }
    })
  })
  assert.ok(reducedSelectors.has(".cv-studio-shell-layout"), ".cv-studio-shell-layout must disable transitions under reduced motion")
  assert.match(workspaceSource, /transition-\[padding\][^"]*motion-reduce:transition-none/)

  // A narrow window: the panes float over the conversation instead of shrinking it; a wide one docks.
  // The coordinator's narrow tabs went with the old Missions Overview: every narrow window overlays.
  assert.match(workspaceSource, /return panes\.narrow \? "overlay" : "docked"/)
  // Every resizing edge is a separator a keyboard reaches and names.
  for (const source of [workspaceSource, hostSource]) {
    assert.match(source, /role="separator"\s+tabIndex=\{0\}/)
    assert.match(source, /aria-label=\{studioT\("studio\.panes\.resize"\)\}/)
    assert.match(source, /aria-valuenow=/)
    assert.match(source, /onKeyDown=/)
  }
})
