/**
 * D-2 (lot F · F3, 25 Sep 2026): developer tools exist only in a debug build.
 *
 * A release build of the shell carries no `devtools` feature, so its webview has
 * no developer tools and the shell's "Toggle DevTools" action is compiled only
 * into a debug build. Under the "no dead controls" rule the Studio then offers
 * nothing that only opens them: Settings ▸ Keyboard shortcuts lists no "Toggle
 * developer tools" row, and the desktop menu's keyboard door does not claim
 * Ctrl+Shift+I. A debug build (`capabilities.developerTools === true`) keeps
 * both, unchanged.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import ts from "typescript"

import { CODEVALANCHE_KEYBOARD_SHORTCUTS } from "../../lib/ui/keyboard-shortcuts.ts"
import {
  EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT,
  EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
} from "../../lib/ui/keyboard-keymap.ts"
import {
  CODEVALANCHE_DEVELOPER_TOOLS_SHORTCUT_ROW_IDS,
  listCodevalancheKeyboardShortcutsForDeveloperTools,
  readCodevalancheDesktopDeveloperToolsAvailable,
  resolveCodevalancheDesktopMenuKeyRoute,
  type CodevalancheDesktopMenuKeyEvent,
} from "../../lib/ui/keyboard-desktop-menu.ts"

const REPO_ROOT = process.cwd()

function read(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relative), "utf8").replace(/\r\n/g, "\n")
}

const CTRL_SHIFT_I: CodevalancheDesktopMenuKeyEvent = {
  key: "I",
  code: "KeyI",
  ctrlKey: true,
  altKey: false,
  shiftKey: true,
  metaKey: false,
}

function route(developerToolsAvailable: boolean) {
  return resolveCodevalancheDesktopMenuKeyRoute({
    event: CTRL_SHIFT_I,
    keymap: EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
    platform: "other",
    context: EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT,
    routing: "renderer",
    target: "none",
    shellActionsAvailable: true,
    ctrlAltIsAltGraph: true,
    rows: listCodevalancheKeyboardShortcutsForDeveloperTools(CODEVALANCHE_KEYBOARD_SHORTCUTS, developerToolsAvailable),
  })
}

test("only the shell's own `true` says this build has developer tools", () => {
  assert.equal(readCodevalancheDesktopDeveloperToolsAvailable({ codevalancheDesktop: { capabilities: { developerTools: true } } }), true)
  for (const globalLike of [
    { codevalancheDesktop: { capabilities: { developerTools: false } } },
    { codevalancheDesktop: { capabilities: { developerTools: "true" } } },
    { codevalancheDesktop: { capabilities: {} } },
    { codevalancheDesktop: { capabilities: null } },
    { codevalancheDesktop: {} },
    {},
    null,
    undefined,
  ]) {
    assert.equal(readCodevalancheDesktopDeveloperToolsAvailable(globalLike), false, JSON.stringify(globalLike))
  }
  // A plain node process, like a browser tab, has no desktop shell at all.
  assert.equal(readCodevalancheDesktopDeveloperToolsAvailable(), false)
})

test("a build without developer tools lists every shortcut row but theirs", () => {
  assert.deepEqual(CODEVALANCHE_DEVELOPER_TOOLS_SHORTCUT_ROW_IDS, ["menu-devtools"])
  assert.ok(CODEVALANCHE_KEYBOARD_SHORTCUTS.some((row) => row.id === "menu-devtools"), "the registry row stays")

  const release = listCodevalancheKeyboardShortcutsForDeveloperTools(CODEVALANCHE_KEYBOARD_SHORTCUTS, false)
  assert.deepEqual(
    CODEVALANCHE_KEYBOARD_SHORTCUTS.filter((row) => !release.includes(row)).map((row) => row.id),
    ["menu-devtools"],
  )
  const debug = listCodevalancheKeyboardShortcutsForDeveloperTools(CODEVALANCHE_KEYBOARD_SHORTCUTS, true)
  assert.deepEqual(debug.map((row) => row.id), CODEVALANCHE_KEYBOARD_SHORTCUTS.map((row) => row.id))
})

test("a build without developer tools does not claim Ctrl+Shift+I; a debug build still toggles them", () => {
  assert.equal(route(false), null)
  assert.deepEqual(route(true), { kind: "shell", rowId: "menu-devtools", menuId: "menu-devtools" })
})

test("the Settings list and the keyboard door ask the shell which build this is", () => {
  const panel = read("app/studio/settings/_components/CodevalancheKeyboardShortcutsPanel.tsx")
  assert.match(panel, /setDeveloperToolsAvailable\(readCodevalancheDesktopDeveloperToolsAvailable\(\)\)/u)
  assert.match(
    panel,
    /listCodevalancheKeyboardShortcutsForDeveloperTools\(\n\s*filterCodevalancheKeyboardShortcuts\(listCodevalancheOfferedKeyboardShortcuts\(rows\), query, platform, describeShortcutGroup\),\n\s*developerToolsAvailable,\n\s*\)/u,
  )
  // Pin the actual mount callback, without requiring its capability read to
  // precede the desktop-availability read in the same effect.
  const source = ts.createSourceFile("panel.tsx", panel, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const component = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "CodevalancheKeyboardShortcutsPanel")
  assert.ok(component?.body)
  let declaration: ts.VariableDeclaration | undefined
  let mount: ts.CallExpression | undefined
  const reads: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "[developerToolsAvailable, setDeveloperToolsAvailable]") declaration = node
    if (ts.isCallExpression(node)) {
      if (node.expression.getText(source) === "readCodevalancheDesktopDeveloperToolsAvailable") reads.push(node)
      if (node.expression.getText(source) === "useEffect" && node.arguments[0]?.getText(source).includes("setDeveloperToolsAvailable")) mount = node
    }
    ts.forEachChild(node, visit)
  }
  visit(component.body)
  assert.equal(declaration?.initializer?.getText(source), "useState(false)", "server render starts with no developer tools")
  assert.ok(mount)
  assert.equal(mount.arguments[1]?.getText(source), "[]", "the shell is read after mount")
  const callback = mount.arguments[0]
  assert.equal(reads.length, 1)
  assert.ok(reads.every(call => call.pos >= callback.pos && call.end <= callback.end), "no shell capability read during server render")
  for (const available of [false, true]) {
    const observations: unknown[] = []
    const effect = new Function("readCodevalancheDesktopModeFromGlobal", "readCodevalancheDesktopDeveloperToolsAvailable", "setDesktopAvailable", "setDeveloperToolsAvailable",
      `return (${callback.getText(source)})`)(
      () => ({ enabled: true }),
      () => { observations.push("read"); return readCodevalancheDesktopDeveloperToolsAvailable({ codevalancheDesktop: { capabilities: { developerTools: available } } }) },
      (value: boolean) => observations.push(["desktop", value]),
      (value: boolean) => observations.push(["developerTools", value]),
    )
    assert.deepEqual(observations, [], "creating the callback cannot read the shell")
    effect()
    assert.deepEqual(observations, [["desktop", true], "read", ["developerTools", available]], "mount publishes the actual release/debug capability")
  }

  const hook = read("app/studio/_components/useCodevalancheDesktopMenuKeyboard.ts")
  assert.match(
    hook,
    /rows: listCodevalancheKeyboardShortcutsForDeveloperTools\(\n\s*CODEVALANCHE_KEYBOARD_SHORTCUTS,\n\s*readCodevalancheDesktopDeveloperToolsAvailable\(globalLike\),\n\s*\)/u,
  )
})

test("the shell's answer is its build: the bridge flag is substituted from release_seal", () => {
  const bridge = read("desktop/src-tauri/src/desktop-host-bridge.js")
  assert.match(bridge, /developerTools: '__DEVELOPER_TOOLS_AVAILABLE__' === 'true',/u)
  const lib = read("desktop/src-tauri/src/lib.rs")
  assert.match(
    lib,
    /"__DEVELOPER_TOOLS_AVAILABLE__",\n\s*if release_seal::developer_tools_available\(\) \{/u,
  )
  const seal = read("desktop/src-tauri/src/release_seal.rs")
  assert.match(seal, /pub const fn developer_tools_available\(\) -> bool \{\n\s*cfg!\(debug_assertions\)\n\}/u)
  // And the shell's own action exists only in a debug build.
  const menu = read("desktop/src-tauri/src/menu/mod.rs")
  assert.match(menu, /#\[cfg\(debug_assertions\)\]\nfn toggle_developer_tools/u)
  assert.match(menu, /#\[cfg\(not\(debug_assertions\)\)\]\nfn toggle_developer_tools/u)
})
