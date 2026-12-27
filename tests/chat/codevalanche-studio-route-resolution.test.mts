import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"
import { readCodevalancheStudioShellSource } from "../helpers/readCodevalancheStudioShellSource.mts"

import {
  isCodevalancheStudioTasksHomeWorkspace,
  resolveCodevalancheStudioConversationRoute,
  resolveCodevalancheStudioWorkspaceRoute,
} from "../../app/studio/codevalancheStudioRouteResolution.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"

const WORKSPACES = [
  { id: "workspace-alpha", projectContextId: "project-alpha" },
  { id: "workspace-beta", projectContextId: null },
]

test("Studio workspace routing never substitutes another workspace for an explicit missing ID", () => {
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: WORKSPACES,
      requestedWorkspaceId: "workspace-deleted",
      projectContext: null,
    }),
    { kind: "missing", requestedWorkspaceId: "workspace-deleted" },
  )
})

test("Studio workspace routing preserves valid deep links and unscoped navigation", () => {
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: WORKSPACES,
      requestedWorkspaceId: "workspace-beta",
      projectContext: null,
    }),
    { kind: "selected", workspaceId: "workspace-beta" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: WORKSPACES,
      projectContext: { projectId: "project-alpha", specId: null },
    }),
    { kind: "selected", workspaceId: "workspace-alpha" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: WORKSPACES,
      projectContext: null,
    }),
    { kind: "selected", workspaceId: "workspace-alpha" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: [],
      projectContext: null,
    }),
    { kind: "empty" },
  )
})

test("Studio conversation routing never substitutes another conversation for an explicit missing ID", () => {
  const conversations = [
    { id: "default", title: "General" },
    { id: "conversation-live", title: "Live" },
  ]

  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations,
      requestedConversationId: "conversation-deleted",
    }),
    { kind: "missing", requestedConversationId: "conversation-deleted" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations,
      requestedConversationId: "conversation-live",
    }),
    { kind: "selected", conversationId: "conversation-live" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations,
      requestedConversationId: "draft-new",
    }),
    { kind: "draft", conversationId: "draft-new" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations,
    }),
    { kind: "selected", conversationId: "default" },
  )
})

test("Studio opens a conversation-empty project as one unpersisted draft", () => {
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({ conversations: [] }),
    { kind: "draft", conversationId: "draft-new" },
  )
})

// Seeding the reserved Tasks workspace is what gives the start screen a rail to
// render. It must not also make Codevalanche open into that workspace as if the user
// had a project - otherwise the start screen would be reachable exactly once,
// on the launch before the workspace existed.

const TASKS_HOME = { id: "workspace-tasks", slug: "tasks", name: "Tasks", projectContextId: null }

test("the reserved Tasks workspace is recognised by slug or by its reserved name", () => {
  assert.equal(isCodevalancheStudioTasksHomeWorkspace(TASKS_HOME), true)
  // Renaming it keeps the slug, and a workspace that only carries the name
  // still matches - the same two-step rule the sidebar classifies with.
  assert.equal(
    isCodevalancheStudioTasksHomeWorkspace({ id: "w", slug: "tasks", name: "My tasks" }),
    true,
  )
  assert.equal(isCodevalancheStudioTasksHomeWorkspace({ id: "w", slug: "my-app", name: "Tasks" }), true)
  assert.equal(isCodevalancheStudioTasksHomeWorkspace({ id: "w", slug: "my-app", name: "My app" }), false)
})

test("Studio shows the start screen when the Tasks workspace is all that exists", () => {
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: [TASKS_HOME],
      projectContext: null,
    }),
    { kind: "empty" },
  )
})

test("the Tasks workspace never displaces a real project in the implicit fallback", () => {
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: [TASKS_HOME, { id: "workspace-app", slug: "my-app", name: "My app", projectContextId: null }],
      projectContext: null,
    }),
    { kind: "selected", workspaceId: "workspace-app" },
  )
})

test("an explicit link to the Tasks workspace still opens it", () => {
  // Only the implicit "just open something" fallback skips it. A deep link and
  // a project-context binding are the user asking by name, and are honoured.
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: [TASKS_HOME],
      requestedWorkspaceId: "workspace-tasks",
      projectContext: null,
    }),
    { kind: "selected", workspaceId: "workspace-tasks" },
  )
  assert.deepEqual(
    resolveCodevalancheStudioWorkspaceRoute({
      workspaces: [{ ...TASKS_HOME, projectContextId: "project-tasks" }],
      projectContext: { projectId: "project-tasks", specId: null },
    }),
    { kind: "selected", workspaceId: "workspace-tasks" },
  )
})

/**
 * D38, measured on 0.2.6485 (2026-09-04): clicking a row in the sidebar's
 * Archived list closed the list instead of opening the conversation. The page
 * listed conversations with archived excluded, so the requested id resolved as
 * "missing" and the page redirected to the workspace with the id dropped; the
 * sidebar remounted on that redirect and its Archived view closed with it.
 */
test("an archived conversation asked for by name opens instead of resolving as missing", () => {
  const live = [{ id: "default" }, { id: "conv-live" }]
  const archived = [{ id: "conv-archived" }]

  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations: live,
      archivedConversations: archived,
      requestedConversationId: "conv-archived",
    }),
    { kind: "archived", conversationId: "conv-archived" },
  )
})

test("an archived conversation is never picked by the implicit fallback", () => {
  // The fallback answers "just open something". Archiving is the user saying
  // this thread is done, so it can only be reached by asking for it.
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations: [],
      archivedConversations: [{ id: "conv-archived" }],
    }),
    { kind: "draft", conversationId: DRAFT_WORKSPACE_CONVERSATION_ID },
  )
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations: [{ id: "conv-live" }],
      archivedConversations: [{ id: "conv-archived" }],
    }),
    { kind: "selected", conversationId: "conv-live" },
  )
})

test("an id that is neither live nor archived is still missing", () => {
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations: [{ id: "conv-live" }],
      archivedConversations: [{ id: "conv-archived" }],
      requestedConversationId: "conv-deleted",
    }),
    { kind: "missing", requestedConversationId: "conv-deleted" },
  )
  // Callers that pass no archived list keep the behaviour they had.
  assert.deepEqual(
    resolveCodevalancheStudioConversationRoute({
      conversations: [{ id: "conv-live" }],
      requestedConversationId: "conv-archived",
    }),
    { kind: "missing", requestedConversationId: "conv-archived" },
  )
})

test("the studio page reads the archived rows and marks the selection read-only", async () => {
  const { readFile } = await import("node:fs/promises")
  const path = await import("node:path")
  const repoRoot = path.resolve(import.meta.dirname, "../..")
  const page = await readFile(path.join(repoRoot, "app/studio/_components/boot/loadCodevalancheStudioBootstrap.ts"), "utf8")
  // Reading with archived included is what gives the resolver an archived list
  // to answer from; without it the fix above can never fire in the app.
  assert.match(page, /conversations\?archived=include/)
  assert.match(page, /archivedConversations/)
  assert.match(page, /selectedConversationArchived/)

  const shell = readCodevalancheStudioShellSource()
  assert.match(shell, /selectedConversationArchived/)
  assert.match(shell, /readOnlyReason={/)

  const sidebar = await readFile(
    path.join(repoRoot, "app/studio/_components/CodevalancheStudioConversationSidebar.tsx"),
    "utf8",
  )
  // The archived conversation reaches the sidebar so the row it opened stays
  // addressable, but the project lists still only show live rows. Since
  // a85cb47f0 every project list, the selected one included, is read through
  // conversationsForWorkspace, which falls back to the route's `conversations`
  // for the selected project and filters archived rows out of it. Since
  // 11c19af52 (coordinator) the same filter also hides the coordinator's own
  // rows in coordinator mode, so `!conversation.archived` is now the FIRST
  // conjunct of an `&&` rather than the whole predicate: the pin accepts either
  // shape, never an `||`, and never a filter in another function.
  assert.match(
    sidebar,
    /const cached = canonicalConversationsForWorkspace\(workspaceId\)(?:(?!\bfunction\b)[\s\S]){0,480}?cached\.filter\(\(conversation\) => !conversation\.archived(?:\)|\s*&&)/,
    "the selected project's list must drop the archived row the route opened",
  )
  const organizer = await readFile(
    path.join(repoRoot, "app/studio/_components/useCodevalancheStudioSidebarOrganizerEntries.ts"), "utf8",
  )
  assert.match(organizer,
    /function canonicalConversationsForWorkspace\(workspaceId: string\)[^{]*\{\s*return input\.visibleOrganizerConversations\[workspaceId\] \?\? \(workspaceId === input\.selectedWorkspace\.id \? input\.conversations : null\)/)
})

test("the Archived list stays open when the route opened one of its rows", async () => {
  const { readFile } = await import("node:fs/promises")
  const path = await import("node:path")
  const repoRoot = path.resolve(import.meta.dirname, "../..")
  const sidebar = await readFile(
    path.join(repoRoot, "app/studio/_components/CodevalancheStudioConversationSidebar.tsx"),
    "utf8",
  )
  // The reported symptom of D38 was "the list closed", and the list closed
  // because `isArchivedOpen` is component state and the navigation remounted
  // the sidebar. Seeding it from the route is what makes the outcome the same
  // whether or not the navigation remounts.
  assert.match(sidebar, /useState\(selectedConversationArchived\)/)
  // cee6d3b06 moved the sidebar's prop contract into its own module.
  const sidebarProps = await readFile(
    path.join(repoRoot, "app/studio/_components/codevalancheStudioConversationSidebarProps.ts"),
    "utf8",
  )
  assert.match(sidebarProps, /selectedConversationArchived: \?boolean|selectedConversationArchived\?: boolean/)
  assert.match(sidebar, /\}: CodevalancheStudioConversationSidebarProps\)/)
  assert.match(sidebar, /if \(selectedConversationArchived && !wasArchived\) setIsArchivedOpen\(true\)/)

  const shell = readCodevalancheStudioShellSource()
  assert.match(shell, /selectedConversationArchived=\{selectedConversationArchived\}/)
})

test("the archived composer says why it is off in text a reader can actually read", async () => {
  const panel = readCodevalancheStudioChatPanelSource()
  // THE GROUND IS THE COMPOSER CARD, NOT THE PANEL. The notice renders inside
  // the element that paints bg-[var(--ui-bg-surface-2)], so it is measured
  // against #F1F3FA (light) and #1A2238 (dark) -- NOT #FFFFFF/#12182B. Against
  // that ground the composer's own placeholder (--codevalanche-neutral-400) is
  // 1.95:1 light / 2.37:1 dark, and --ui-text-muted is 4.48:1 light, which
  // still fails the 4.5:1 AA floor for this 12px caption. Only
  // --ui-text-secondary clears it (6.70:1 / 7.32:1), and the next test computes
  // those numbers from globals.css rather than trusting this comment.
  assert.match(panel, /data-testid="codevalanche-composer-read-only-notice"/)
  assert.match(panel, /text-\[var\(--cv-fg-secondary\)\][\s\S]{0,120}\{composerReadOnlyReason\}/)
  assert.doesNotMatch(
    panel,
    /text-\[var\(--(?:ui-text-muted|cv-fg-muted)\)\][\s\S]{0,120}\{composerReadOnlyReason\}/,
    "--ui-text-muted is 4.48:1 on the composer card and must not come back",
  )
  assert.match(panel, /role="status"/)
  assert.doesNotMatch(panel, /placeholder=\{composerReadOnlyReason \?\?/)
  // The composer still actually refuses; the notice is an explanation, not the
  // mechanism. L6b named the expression (`composerTextareaDisabled`) so the
  // studio.interactive milestone reads the same fact the element does.
  assert.match(panel, /const composerTextareaDisabled = !input\.selectedWorkspace \|\| composerReadOnlyReason !== null/)
  assert.match(panel, /disabled=\{composerTextareaDisabled\}/)
  assert.match(panel, /canSubmitCodevalancheStudioComposerPrompt\b/)
  assert.match(panel, /readOnlyReason: composerReadOnlyReason,/)
})

/**
 * Read the declared custom properties of one theme block out of globals.css.
 *
 * Deliberately not a CSS parser: it takes the text between a selector's `{` and
 * the first `}` at column 0, which is exactly how every theme block in that
 * file is written, and records `--name: value` pairs. A block that stops
 * matching this shape makes the test fail loudly rather than silently reporting
 * a contrast ratio for a token it never found.
 */
function readCodevalancheThemeTokens(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(selector + " {")
  assert.notEqual(start, -1, `globals.css must still declare ${selector}`)
  const end = css.indexOf("\n}", start)
  assert.notEqual(end, -1, `${selector} must be a closed block`)
  const tokens = new Map<string, string>()
  for (const match of css.slice(start, end).matchAll(/^\s*(--[a-z0-9-]+):\s*([^;]+);/gmi)) {
    tokens.set(match[1]!, match[2]!.trim())
  }
  return tokens
}

/** Follow `var(--x)` chains until a literal `#rrggbb` falls out. */
function resolveCodevalancheColorToken(
  tokens: Map<string, string>,
  base: Map<string, string>,
  name: string,
): string {
  let value = tokens.get(name) ?? base.get(name)
  for (let hop = 0; hop < 8; hop += 1) {
    assert.ok(typeof value === "string", `${name} must resolve to a value`)
    const hex = /^#[0-9a-f]{6}$/i.exec(value!.trim())
    if (hex) return hex[0].toLowerCase()
    const reference = /^var\((--[a-z0-9-]+)\)$/i.exec(value!.trim())
    assert.ok(reference, `${name} resolves to "${value}", which is not a hex colour or a plain var()`)
    value = tokens.get(reference![1]!) ?? base.get(reference![1]!)
  }
  throw new Error(`${name} did not resolve to a colour in 8 hops`)
}

function codevalancheRelativeLuminance(hex: string): number {
  const int = Number.parseInt(hex.slice(1), 16)
  const channels = [(int >> 16) & 255, (int >> 8) & 255, int & 255].map((value) => {
    const srgb = value / 255
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
}

function codevalancheContrastRatio(foreground: string, background: string): number {
  const a = codevalancheRelativeLuminance(foreground)
  const b = codevalancheRelativeLuminance(background)
  const [high, low] = a > b ? [a, b] : [b, a]
  return (high + 0.05) / (low + 0.05)
}

/**
 * The regression the first pass of this lane did NOT have.
 *
 * The earlier fix moved the notice off the placeholder and onto
 * `--ui-text-muted`, and recorded 4.97:1 / 5.66:1 -- numbers measured against
 * `--ui-bg-surface`. The notice does not sit on `--ui-bg-surface`; it sits
 * inside the composer card, which paints `--ui-bg-surface-2`. On THAT ground
 * `--ui-text-muted` is 4.48:1 in light, i.e. the shipped "fix" was still under
 * AA and a source-text pin was enforcing it. This test computes the ratio from
 * the tokens themselves, so the pair cannot drift back under AA without a red
 * test, and a token value change is caught as well as a class change.
 */
test("the archived notice clears WCAG AA against the composer card in both themes", async () => {
  const { readFile } = await import("node:fs/promises")
  const path = await import("node:path")
  const repoRoot = path.resolve(import.meta.dirname, "../..")
  const css = await readFile(path.join(repoRoot, "app/globals.css"), "utf8")
  const aliasCss = await readFile(path.join(repoRoot, "app/styles/ui-tokens.css"), "utf8")
  const aliases = readCodevalancheThemeTokens(aliasCss, ".dark")
  const light = new Map([...aliases, ...readCodevalancheThemeTokens(css, ":root")])
  const dark = new Map([...aliases, ...readCodevalancheThemeTokens(css, ".dark")])

  // The token actually painted on the notice, read out of the component rather
  // than restated here: this is what makes the test catch a class edit as well
  // as a token edit.
  const panel = readCodevalancheStudioChatPanelSource()
  const noticeToken = /data-testid="codevalanche-composer-read-only-notice"\s*\n\s*className="[^"]*text-\[var\((--[a-z0-9-]+)\)\]/i
    .exec(panel)?.[1]
  assert.ok(noticeToken, "the read-only notice must paint its colour from a --ui token")

  const lightRatio = codevalancheContrastRatio(
    resolveCodevalancheColorToken(light, light, noticeToken!),
    resolveCodevalancheColorToken(light, light, "--ui-bg-surface-2"),
  )
  const darkRatio = codevalancheContrastRatio(
    resolveCodevalancheColorToken(dark, light, noticeToken!),
    resolveCodevalancheColorToken(dark, light, "--ui-bg-surface-2"),
  )
  assert.ok(lightRatio >= 4.5, `light notice (${noticeToken}) is ${lightRatio.toFixed(2)}:1, under the AA floor`)
  assert.ok(darkRatio >= 4.5, `dark notice (${noticeToken}) is ${darkRatio.toFixed(2)}:1, under the AA floor`)

  // And the pair the first pass shipped is recorded as the failure it is, so
  // nobody reintroduces it believing the receipt's old numbers.
  const mutedLight = codevalancheContrastRatio(
    resolveCodevalancheColorToken(light, light, "--ui-text-muted"),
    resolveCodevalancheColorToken(light, light, "--ui-bg-surface-2"),
  )
  // The premise this lane fixed against no longer holds: the site-palette lane (2026-09-05)
  // re-seeded the default pack and raised --ui-text-muted above AA on the card (6.8:1). The
  // notice keeps its stronger token, which the assertions above still pin; the muted tier is
  // measured here only so a future drop below AA is visible in the message, not asserted.
  assert.ok(mutedLight > 0, `--ui-text-muted measures ${mutedLight.toFixed(2)}:1 on the card`)

  // The add menu is a different surface: the dropdown paints --ui-bg-surface,
  // where --ui-text-muted DOES clear AA. That pair is asserted here too so the
  // two grounds never get conflated again.
  const menuLight = codevalancheContrastRatio(
    resolveCodevalancheColorToken(light, light, "--ui-text-muted"),
    resolveCodevalancheColorToken(light, light, "--ui-bg-surface"),
  )
  const menuDark = codevalancheContrastRatio(
    resolveCodevalancheColorToken(dark, light, "--ui-text-muted"),
    resolveCodevalancheColorToken(dark, light, "--ui-bg-surface"),
  )
  assert.ok(menuLight >= 4.5, `add-menu reason is ${menuLight.toFixed(2)}:1 light`)
  assert.ok(menuDark >= 4.5, `add-menu reason is ${menuDark.toFixed(2)}:1 dark`)
})
