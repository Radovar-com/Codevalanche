import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

type SelectionModule = {
  CODEVALANCHE_DESKTOP_PTY_CHAT_SELECTION_MAX_CHARS?: number
  buildCodevalancheDesktopPtyChatSelection?: (input: {
    sessionId: string
    title: string
    selectedText: string
    lineStart?: number
    lineEnd?: number
  }) => null | {
    sessionId: string
    sessionLabel: string
    text: string
    prompt: string
    truncated: boolean
  }
  formatCodevalancheDesktopPtySessionIdentity?: (input: {
    sessionId: string
    title: string
  }) => string
}

async function loadSelectionModule(): Promise<SelectionModule> {
  return import("../../lib/desktop/chat/codevalancheDesktopPtyChatSelection.ts")
    .catch(() => ({} as SelectionModule))
}

test("terminal add-to-chat data is bounded and defensively redacts selected secrets", async () => {
  const selectionModule = await loadSelectionModule()
  assert.equal(
    typeof selectionModule.buildCodevalancheDesktopPtyChatSelection,
    "function",
    "the terminal selection boundary exists",
  )

  const secret = "sk-proj-this-must-never-reach-chat"
  const selection = selectionModule.buildCodevalancheDesktopPtyChatSelection!({
    sessionId: "terminal-a1b2c3d4",
    title: "PowerShell",
    selectedText: `OPENAI_API_KEY=${secret}\r\n${"visible output ".repeat(300)}`,
    lineStart: 7,
    lineEnd: 8,
  })

  assert.ok(selection)
  assert.equal(selection.sessionId, "terminal-a1b2c3d4")
  assert.equal(selection.text.includes(secret), false)
  assert.equal(selection.prompt.includes(secret), false)
  assert.match(selection.text, /<redacted>/)
  assert.equal(selection.truncated, true)
  assert.ok(
    selection.text.length <= selectionModule.CODEVALANCHE_DESKTOP_PTY_CHAT_SELECTION_MAX_CHARS!,
    "only a bounded terminal excerpt crosses into chat",
  )
  assert.match(selection.prompt, /PowerShell/)
  assert.match(selection.prompt, /terminal-a1b2c3d4/)
  assert.match(selection.prompt, /lines 7-8/)
})

test("terminal identity survives reconnect and distinguishes same-shell tabs", async () => {
  const selectionModule = await loadSelectionModule()
  assert.equal(typeof selectionModule.formatCodevalancheDesktopPtySessionIdentity, "function")

  const first = { sessionId: "pty-session-111111", title: "PowerShell" }
  const second = { sessionId: "pty-session-222222", title: "PowerShell" }
  const firstLabel = selectionModule.formatCodevalancheDesktopPtySessionIdentity!(first)

  assert.equal(
    selectionModule.formatCodevalancheDesktopPtySessionIdentity!({ ...first }),
    firstLabel,
    "the host session id yields the same label after reconnect",
  )
  assert.notEqual(
    selectionModule.formatCodevalancheDesktopPtySessionIdentity!(second),
    firstLabel,
    "two PowerShell terminals stay visibly distinct",
  )
})

test("blank terminal selections cannot create chat context", async () => {
  const selectionModule = await loadSelectionModule()
  assert.equal(typeof selectionModule.buildCodevalancheDesktopPtyChatSelection, "function")
  assert.equal(
    selectionModule.buildCodevalancheDesktopPtyChatSelection!({
      sessionId: "terminal-empty",
      title: "PowerShell",
      selectedText: " \r\n\t ",
    }),
    null,
  )
})

test("a selected block reaches the chat with the indentation it had", async () => {
  const { buildCodevalancheDesktopPtyChatSelection: build } = await loadSelectionModule()
  const text = (selectedText: string) => build!({ sessionId: "terminal-a1b2c3d4", title: "bash", selectedText })!.text
  assert.equal(text("  host: localhost\r\n  port: 80\r\n"), "  host: localhost\n  port: 80")
  assert.equal(text("\n   \n\tif ready:\n\t\trun()\n\n\treturn 1\n \n"), "\tif ready:\n\t\trun()\n\n\treturn 1")
  assert.equal(text("    API_TOKEN=synthetic-value\n    next"), "    API_TOKEN=<redacted>\n    next")

  const long = build!({ sessionId: "terminal-a1b2c3d4", title: "bash", selectedText: `    ${"x".repeat(1_998)}` })!
  assert.deepEqual([long.text.length, long.truncated], [2_000, true], "the indentation counts toward the limit")
})

test("the mounted terminal exposes one explicit selection-to-composer action", async () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..")
  const [surface, paneContent, chatContainer] = await Promise.all([
    fs.readFile(path.join(repoRoot, "app/studio/_components/CodevalancheStudioPtyTerminalSurface.tsx"), "utf8"),
    // The Terminal pane (owner, 14 Oct 2026) mounts the surface with the composer's sink.
    fs.readFile(path.join(repoRoot, "app/studio/_components/CodevalancheStudioPaneContent.tsx"), "utf8"),
    fs.readFile(path.join(repoRoot, "app/studio/_components/containers/useAgentChatSidePanel.ts"), "utf8"),
  ])

  assert.match(surface, /terminal\.onSelectionChange/)
  assert.match(surface, /data-testid="codevalanche-studio-pty-add-to-chat"/)
  // The action renders only where a composer can receive the text (the bottom
  // panel has none since 6c747b2bb), so the call is optional-chained there.
  assert.match(surface, /input\.onAddSelectionToChat(?:\?\.)?\(chatSelection\.prompt\)/)
  assert.match(paneContent, /onAddSelectionToChat=\{input\.renderProps\.onAddTerminalSelectionToChat\}/)
  assert.match(chatContainer, /dispatch\(\{ type: "chat\/setPrompt", prompt: next \}\)/)
  assert.match(chatContainer, /textarea\.focus\(\)/)
})
