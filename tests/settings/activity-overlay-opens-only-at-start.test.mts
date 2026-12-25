import assert from "node:assert/strict"
import test from "node:test"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

const UI = "app/studio/_components/"
const AUTO_OPEN = "./codevalancheStudioActivityOverlayAutoOpen.ts"

/** One start of the app: fresh modules, the storage of the last one. */
function startApp(store: Map<string, string>) {
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      },
    }),
  })
  // React is swapped per mounted component; the modules, and the latch in them, stay the same.
  let current: ReturnType<typeof createHookHost>["react"]
  const react = new Proxy({}, { get: (_target, name) => Reflect.get(current, name) })
  const autoOpen = loadWholeModule(`${UI}codevalancheStudioActivityOverlayAutoOpen.ts`, { react })
  const settings = loadWholeModule(`${UI}codevalancheStudioActivitySettings.ts`, { react, [AUTO_OPEN]: autoOpen })
  function mount<T>(use: () => T) {
    const host = createHookHost()
    const render = () => {
      current = host.react
      return host.render(use)
    }
    render()
    return { render, unmount: () => host.dispose() }
  }
  return {
    /** The Activity overlay of one project, as its component wires the two hooks. */
    openProject() {
      const overlay = { open: false }
      const onOpenChange = (open: boolean) => { overlay.open = open }
      const mounted = mount(() => {
        const { preferences, preferencesRead } = settings.useCodevalancheStudioActivitySettings()
        autoOpen.useCodevalancheActivityOverlayAutoOpen({
          open: overlay.open, panelDefaultOpen: preferences.panelDefaultOpen, preferencesRead, onOpenChange,
        })
      })
      const settle = () => { mounted.render(); mounted.render(); return overlay.open }
      return { settle, close: () => { overlay.open = false }, unmount: mounted.unmount }
    },
    openSettings() {
      const mounted = mount(() => settings.useCodevalancheStudioActivitySettings())
      return { setOpenAtStart: (open: boolean) => mounted.render().setPanelDefaultOpen(open) }
    },
  }
}

test("turning on \"Open Activity when Codevalanche starts\" waits for the next start", () => {
  const store = new Map<string, string>()
  const app = startApp(store)
  const project = app.openProject()
  assert.equal(project.settle(), false)
  app.openSettings().setOpenAtStart(true)
  assert.equal(project.settle(), false, "the overlay opens on a click for the rest of this session")
  project.unmount()
  assert.equal(app.openProject().settle(), false, "nor on a project switch")

  const restarted = startApp(store)
  const first = restarted.openProject()
  assert.equal(first.settle(), true, "the next start opens it")
  first.close()
  assert.equal(first.settle(), false, "once")
  first.unmount()
  assert.equal(restarted.openProject().settle(), false, "and not on a project switch")
})

test("the switch turned on before any project was opened also waits for the next start", () => {
  const store = new Map<string, string>()
  const app = startApp(store)
  app.openSettings().setOpenAtStart(true)
  assert.equal(app.openProject().settle(), false)
  assert.equal(startApp(store).openProject().settle(), true)
})
