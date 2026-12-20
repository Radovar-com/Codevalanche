import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

function hasStartingSwitch(node: any): any {
  if (Array.isArray(node)) return node.map(hasStartingSwitch).find(Boolean)
  const props = node?.props
  if (props?.state === "none" && typeof props.onCheckedChange === "function") return props
  return props && hasStartingSwitch(props.children)
}

function fixture(t: TestContext) {
  const host = createHookHost()
  t.after(() => host.dispose())
  const activations: string[] = []
  const arrivals: string[] = []
  const destinations: string[][] = []
  const created = deferred<string>()
  const started = deferred<void>()
  const leaf = () => null
  let refreshes = 0
  t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected network request") })
  const { ProjectSettingsCoordinatorTab } = loadWholeModule(
    "app/studio/_components/project-settings/ProjectSettingsCoordinatorTab.tsx",
    {
      react: { ...host.react, useId: () => "coordinator-toggle" },
      "next/navigation": { useRouter: () => ({
        push: (target: string) => { arrivals.push(target) },
        refresh: () => { refreshes++ },
      }) },
      "@/components/ui/icons": { ChevronDown: leaf },
      "@/components/ui/banner": { Banner: leaf },
      "@/components/ui/button": { Button: leaf },
      "@/components/ui/confirm-dialog": { ConfirmDialog: leaf },
      "@/components/ui/screen-states": { BusyIndicator: leaf },
      "@/components/ui/switch": { Switch: leaf },
      "../codevalancheStudioOpenProjectCoordinator.ts": {
        openProjectCoordinatorConversation: (workspaceId: string) => {
          activations.push(workspaceId)
          started.resolve()
          return created.promise
        },
      },
      "../codevalancheStudioProjectsSettingsModel.ts": {
        requestCodevalancheStudioProjectsAction: () => assert.fail("unexpected action"),
      },
      "../codevalancheStudioConversationData.ts": {
        buildStudioConversationHref: (workspaceId: string, conversationId: string) => {
          destinations.push([workspaceId, conversationId])
          return "/synthetic-coordinator"
        },
      },
      "../codevalancheStudioResolvedModelSelection.ts": { formatCodevalancheStudioModelIdAsName: () => assert.fail("unexpected model") },
      "./ProjectSettingsGeneralTab": { PROJECT_SETTINGS_ROW: "" },
      "./ProjectSettingsAgentDefaults": { ProjectSettingsAgentDefaults: leaf },
      "./ProjectSettingsCheckCommands": { ProjectSettingsCheckCommands: leaf },
    },
  )
  const render = (workspaceId = "project-a") => host.render(() => ProjectSettingsCoordinatorTab({
    workspace: { id: workspaceId, name: workspaceId },
    state: "none",
    working: false,
    coordinatorConversationId: null,
    view: null,
    viewFailed: false,
    onRetryView: () => {},
    onLeave: () => { arrivals.push("leave the current window") },
  }))
  return { render, activations, arrivals, destinations, created, started, close: () => host.dispose(), refreshes: () => refreshes }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test("closing project settings while activation is pending leaves the user's location alone", async (t) => {
  const card = fixture(t)
  const toggle = hasStartingSwitch(card.render())
  assert.ok(toggle)
  toggle.onCheckedChange(true)
  await card.started.promise
  assert.deepEqual(card.activations, ["project-a"])
  assert.equal(hasStartingSwitch(card.render()).starting, true)

  // Closing the window removes WindowBody and its Coordinator tab.
  card.close()
  card.created.resolve("coordinator/a")
  await settle()
  assert.deepEqual(card.arrivals, [], "the old window must not close another surface or navigate to its project")
  assert.deepEqual(card.destinations, [])
  assert.equal(card.activations.length, 1)
  assert.equal(card.refreshes(), 1)
})

test("an activation from the previous project cannot navigate after switching away and back", async (t) => {
  const card = fixture(t)
  const toggle = hasStartingSwitch(card.render())
  assert.ok(toggle)
  toggle.onCheckedChange(true)
  await card.started.promise
  card.render("project-b")
  card.render("project-a")
  card.created.resolve("coordinator/a")
  await settle()
  assert.deepEqual(card.arrivals, [])
  assert.deepEqual(card.destinations, [])
  assert.deepEqual(card.activations, ["project-a"])
  assert.equal(card.refreshes(), 1)
})

test("an open project settings window still opens the newly activated Coordinator", async (t) => {
  const card = fixture(t)
  const toggle = hasStartingSwitch(card.render())
  assert.ok(toggle)
  toggle.onCheckedChange(true)
  await card.started.promise
  card.created.resolve("coordinator/a")
  await settle()
  assert.deepEqual(card.arrivals, ["leave the current window", "/synthetic-coordinator"])
  assert.deepEqual(card.destinations, [["project-a", "coordinator/a"]])
  assert.deepEqual(card.activations, ["project-a"])
  assert.equal(card.refreshes(), 1)
})
