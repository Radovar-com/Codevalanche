import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test, { mock } from "node:test"
import { loadLocalModule, REPO_ROOT } from "../components/codevalancheOnboardingCardFixture.mts"

// A folder may be named with 255 characters; the engine takes at most 120 for a project's name
// and refuses the whole request, so the folder could not be opened as a project at all.
const engine = readFileSync(path.join(REPO_ROOT, "desktop/native/rust/codevalanche-projects/src/registry.rs"), "utf8")
const owner = readFileSync(path.join(REPO_ROOT, "desktop/native/rust/codevalanche-projects/src/registry_validation.rs"), "utf8")
const limit = Number(/const WORKSPACE_NAME_SCALARS: usize = (\d+)/u.exec(owner)?.[1])
const engineTakes = (name: string) => name.trim().length > 0 && [...name.trim()].length <= limit

mock.module("next/navigation", { exports: { useRouter: () => ({}), usePathname: () => "/studio", useSearchParams: () => new URLSearchParams() } })
const { createCodevalancheStudioShellActions } = await import("../../app/studio/_components/codevalancheStudioShellActions.ts")
const { formatComposerWorkspaceNameFromPath } = await import("../../app/studio/_components/codevalancheStudioChatPanelShared.ts")

/** The names the three folder openers send for `folder`. */
async function namesFor(folder: string) {
  const sent: Record<string, string> = { composer: formatComposerWorkspaceNameFromPath(folder) }
  const answer = () => Response.json({ workspace: { id: "w-new" } })
  const { registerCodevalancheOnboardingWorkspace } = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts")) as {
    registerCodevalancheOnboardingWorkspace(rootDir: string, fetchImpl: (url: string, init: RequestInit) => Promise<Response>): Promise<{ ok: boolean }>
  }
  await registerCodevalancheOnboardingWorkspace(folder, async (_url, init) => { sent.onboarding = JSON.parse(String(init.body)).name; return answer() })
  const [realFetch, desktop] = [globalThis.fetch, globalThis as { codevalancheDesktop?: unknown }]
  desktop.codevalancheDesktop = { pickWorkspaceFolder: async () => ({ ok: true, canceled: false, path: folder }) }
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => { sent.menu = JSON.parse(String(init?.body)).name; return answer() }) as typeof fetch
  try {
    await createCodevalancheStudioShellActions({
      studioStateRef: { current: { workspaces: [] } }, router: { push() {}, refresh() {} }, setError() {},
      setIsOpeningLocalWorkspaceFolder() {}, setPendingWorkspaceNavigation() {}, setPendingConversationNavigation() {},
    } as never).handleOpenFolderFromMenu()
  } finally {
    globalThis.fetch = realFetch
    delete desktop.codevalancheDesktop
  }
  return sent
}

test("a folder with a name longer than the engine takes still opens, under a shorter name", async () => {
  assert.equal(limit, 120)
  assert.match(engine, /fn valid_name\(v: &Value\)[\s\S]*?s\.chars\(\)\.count\(\) > WORKSPACE_NAME_SCALARS/u)
  for (const folder of [`/work/${"a".repeat(180)}`, `C:\\work\\${"b".repeat(119)}😀${"c".repeat(40)}\\`, `/work/${"d".repeat(119)} rest of a long name`]) {
    const names = await namesFor(folder)
    assert.deepEqual(Object.keys(names).sort(), ["composer", "menu", "onboarding"])
    for (const [opener, name] of Object.entries(names)) {
      assert.ok(engineTakes(name), `${opener}: ${[...name].length} characters`)
      assert.ok(name.isWellFormed(), `${opener}: no half of an emoji`)
      assert.ok(folder.includes(name), `${opener}: the start of the folder's own name`)
    }
  }
})

test("an ordinary folder keeps its whole name", async () => {
  const exact = "é".repeat(120)
  const astral = "🌍".repeat(limit)
  assert.deepEqual(await namesFor(`/work/${astral}`), { composer: astral, menu: astral, onboarding: astral })
  assert.deepEqual(await namesFor("C:\\work\\Proiect nou\\"), { composer: "Proiect nou", menu: "Proiect nou", onboarding: "Proiect nou" })
  assert.deepEqual(await namesFor(`/work/${exact}`), { composer: exact, menu: exact, onboarding: exact })
})
