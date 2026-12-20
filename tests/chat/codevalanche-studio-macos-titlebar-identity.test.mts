import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { readCodevalancheStudioShellSource } from "../helpers/readCodevalancheStudioShellSource.mts"

import {
  isNativeCodevalancheWindow,
  shouldPlaceCodevalancheIdentityInSidebar,
  shouldShowCodevalancheTitleBar,
} from "../../app/studio/_components/codevalancheStudioDesktopLayout.ts"

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, "../..")

async function readRepoFile(relativePath: string) {
  return readFile(path.join(REPO_ROOT, relativePath), "utf8")
}

// 2026-08-27, owner call: Codevalanche's own chrome — identity row, sidebar toggle,
// history arrows — belongs to every surface Codevalanche renders in, browser tab
// included. Only the OS menu bar stays native-only. These assertions used to
// require identity and title bar to DISAPPEAR outside Electron; that is the
// rule that changed, so they now pin the opposite for non-native surfaces.
test("Codevalanche identity and title bar are drawn on every surface, native or browser", () => {
  for (const mode of [
    { enabled: true, source: "electron", platform: "macos" },
    { enabled: true, source: "electron", platform: "windows" },
    { enabled: true, source: "electron", platform: "linux" },
    { enabled: true, source: "local-sidecar", platform: "macos" },
    { enabled: false, source: "web-fallback" },
  ] as const) {
    assert.equal(shouldPlaceCodevalancheIdentityInSidebar(mode), true)
    assert.equal(shouldShowCodevalancheTitleBar(mode), true)
  }
})

test("only a real Electron window claims the OS menu bar and caption gutters", () => {
  assert.equal(isNativeCodevalancheWindow({ enabled: true, source: "electron", platform: "macos" }), true)
  assert.equal(isNativeCodevalancheWindow({ enabled: true, source: "electron", platform: "windows" }), true)
  assert.equal(isNativeCodevalancheWindow({ enabled: true, source: "electron", platform: "linux" }), true)
  assert.equal(isNativeCodevalancheWindow({ enabled: true, source: "local-sidecar", platform: "macos" }), false)
  assert.equal(isNativeCodevalancheWindow({ enabled: false, source: "web-fallback" }), false)
})

test("the menu bar and both OS gutters render only behind the native-window gate", async () => {
  const titleBarSource = await readRepoFile("app/studio/_components/CodevalancheStudioDesktopTitleBar.tsx")
  // The right gutter is still behind the native-window gate, and now ALSO
  // behind "the OS actually paints caption buttons". The Tauri shell runs
  // `decorations: false` and draws its own controls into this row, so reserving
  // 9rem there would leave dead space beside them. Electron, where the OS does
  // paint them, still gets the gutter.
  assert.match(titleBarSource, /input\.isNativeWindow && !windowControlsModel \? "pr-\[var\(--cv-window-controls-inset,144px\)\]" : "pr-3"/)
  assert.match(titleBarSource, /input\.isNativeWindow && keyboardPlatform === "mac"/)
  assert.match(titleBarSource, /\{input\.isNativeWindow \? \(\s*<nav className="ml-3/)
})

test("the window controls live INSIDE the titlebar row, never stacked above it", async () => {
  // The owner rejected stacked rows outright ("nu e de tolerat"): min/max/close
  // sat on their own strip above File/Edit. They now render inside the same
  // <header>, at its right edge.
  const titleBarSource = await readRepoFile("app/studio/_components/CodevalancheStudioDesktopTitleBar.tsx")
  const header = titleBarSource.slice(
    titleBarSource.indexOf("<header"),
    titleBarSource.indexOf("</header>"),
  )
  assert.match(header, /<CodevalancheWindowControlsButtons model=\{windowControlsModel\} \/>/)
  // Rendered only where the renderer draws them: a browser tab and the macOS
  // shell (native traffic lights) both resolve the model to null.
  assert.match(header, /windowControlsModel \? \(/)

  // The standalone strip survives for the chrome branches where this titlebar
  // does not render at all - sign-in and loading - so every window state keeps
  // a close button.
  const controlsSource = await readRepoFile("app/studio/_components/CodevalancheWindowControls.tsx")
  assert.match(controlsSource, /export function CodevalancheWindowControls\(\)/)
  assert.match(controlsSource, /export function CodevalancheWindowControlsButtons\(/)
})

test("desktop identity leaves the title bar and is the first sidebar row immediately before New task", async () => {
  const sidebarSource = await readRepoFile("app/studio/_components/CodevalancheStudioConversationSidebar.tsx")
  const titleBarSource = await readRepoFile("app/studio/_components/CodevalancheStudioDesktopTitleBar.tsx")
  const shellSource = readCodevalancheStudioShellSource()

  assert.doesNotMatch(titleBarSource, /data-testid="codevalanche-desktop-titlebar-identity"/)
  // Lot G — G1 (UI-05b): the button's words are keys of the Studio bundles now.
  assert.match(titleBarSource, /aria-hidden[\s\S]*?w-\[4\.5rem\][\s\S]*?label=\{studioT\(input\.isConversationSidebarCollapsed \? "studio\.controls\.titleBar\.showSidebar" : "studio\.controls\.titleBar\.hideSidebar"\)\}/)
  assert.ok(sidebarSource.includes("<CodevalancheStudioSidebarHeader"), "the sidebar delegates the header to its presentation")
  assert.ok(sidebarSource.includes("!navigationRail && !focusedProject && !focusedTasks"), "the focused views and rail keep their own controls")
  assert.ok(sidebarSource.includes("onStartNewTask={handleStartNewTask}"), "New task uses the actual sidebar action")
  const header = await readRepoFile("app/studio/_components/CodevalancheStudioConversationSidebarButtons.tsx")
  const identityIndex = header.indexOf('data-testid="codevalanche-studio-sidebar-identity"')
  const newTaskIndex = header.indexOf('data-testid="sidebar-new-task"')
  assert.ok(identityIndex >= 0, "the macOS identity row must exist")
  assert.ok(newTaskIndex > identityIndex, "Codevalanche identity must render before New task")

  assert.equal(
    shellSource.match(/showCodevalancheIdentity=\{placeCodevalancheIdentityInSidebar\}/g)?.length,
    2,
    "both sidebar render paths must use the same desktop identity gate",
  )
})
