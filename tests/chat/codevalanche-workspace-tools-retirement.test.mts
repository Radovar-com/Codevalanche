import assert from "node:assert/strict"
import { access, readFile } from "node:fs/promises"
import test from "node:test"
import { readCodevalancheStudioSidebarSource } from "../helpers/readCodevalancheStudioSidebarSource.mts"
import { readCodevalancheStudioShellSource } from "../helpers/readCodevalancheStudioShellSource.mts"

const root = new URL("../../", import.meta.url)

test("Workspace tools has no UI entry point or dialog", async () => {
  await assert.rejects(
    access(new URL("app/studio/_components/CodevalancheStudioWorkspaceToolsDialog.tsx", root)),
    { code: "ENOENT" },
  )

  const [sidebar, settings, sections] = await Promise.all([
    readCodevalancheStudioSidebarSource(),
    readFile(new URL("app/studio/_components/CodevalancheStudioSettingsDialog.tsx", root), "utf8"),
    readFile(new URL("app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx", root), "utf8"),
  ])
  for (const source of [sidebar, settings, sections]) {
    assert.doesNotMatch(source, /Workspace tools|WorkspaceTools|onOpenWorkspaceTools/u)
  }
})
test("Projects header keeps its visible collapse control and shared new-project action", async () => {
  const [sidebar, shell] = await Promise.all([
    readCodevalancheStudioSidebarSource(),
    readCodevalancheStudioShellSource(),
  ])
  assert.match(sidebar, /data-testid="sidebar-projects-add"\s+onClick=\{onNewProject\}\s+aria-label=\{studioT\("studio\.core\.newProject"\)\}/)
  assert.match(sidebar, /aria-expanded=\{sections\.projects\} onClick=\{\(\) => toggleSection\("projects"\)\} data-testid="sidebar-projects-toggle"/)
  assert.match(sidebar, /data-expanded=\{sections\.projects\} aria-hidden=\{sections\.projects \? undefined : true\} inert=\{!sections\.projects\}/)
  assert.match(sidebar, /group-hover\/projects-header:opacity-100 group-focus-within\/projects-header:opacity-100/)
  assert.match(shell, /onNewProject=\{\(\) => openCodevalancheStudioNewProject\(\(\) => void handleOpenFolderFromMenu\(\)\)\}/)
})

test("removing a project never navigates to its or another project's default conversation", async () => {
  const sidebar = readCodevalancheStudioSidebarSource()
  const removal = sidebar.slice(
    sidebar.indexOf("async function handleRemoveProject"),
    sidebar.indexOf("function toggleConversationListExpanded"),
  )
  // Owner, 11 Oct 2026: no General logic at all. The next project opens on its
  // first live conversation, whatever its id, or on the empty draft.
  assert.doesNotMatch(removal, /DEFAULT_WORKSPACE_CONVERSATION_ID/)
  assert.match(removal, /\.find\(\(conversation\) => !conversation\.archived\)/)
  assert.match(removal, /DRAFT_WORKSPACE_CONVERSATION_ID/)
  assert.doesNotMatch(removal, /buildStudioConversationHref\([^,]+,\s*DEFAULT_WORKSPACE_CONVERSATION_ID\)/)
})

test("submitted user messages expose Copy only and profile menu keeps useful actions", async () => {
  const [timeline, accountMenu] = await Promise.all([
    readFile(new URL("app/studio/_components/CodevalancheStudioChatTimeline.tsx", root), "utf8"),
    readFile(new URL("app/studio/_components/CodevalancheStudioSidebarAccountMenu.tsx", root), "utf8"),
  ])
  assert.doesNotMatch(timeline, /Edit message|Retry message|AiUsageChip/)
  assert.match(timeline, /aria-label=\{studioT\("studio\.remaining\.copyMessage"\)\}/)
  // The owner-directed frontend wave (`41e4f44dc`) replaced the "Help" and
  // "Contact support" rows with What's new / Language / Feedback and the
  // account rows. What this case is for survives that: the menu still offers
  // ACTIONS the user can take, every one of them named by a resource rather
  // than an English literal, and it still refuses the rows that were retired
  // for being dead ends.
  for (const key of [
    "studio.core.whatsNew",
    "studio.core.keyboardShortcuts",
    "studio.core.language",
    "studio.core.feedback",
    "studio.core.settings",
  ]) {
    assert.match(
      accountMenu,
      new RegExp(`studioT\\("${key.replaceAll(".", "\\.")}"\\)`, "u"),
      `the profile menu no longer offers ${key}`,
    )
  }
  assert.doesNotMatch(accountMenu, /Diagnostics|disabled=\{true\}|Appearance/)
})
