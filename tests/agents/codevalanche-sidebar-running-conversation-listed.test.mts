import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"

import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

test("a run in a conversation no list has read brings its project's list up to date, once", (t) => {
  const host = createHookHost()
  t.after(() => host.dispose())
  const { useCodevalancheStudioSidebarUnreadRefresh: useRefresh } = loadWholeModule("app/studio/_components/useCodevalancheStudioSidebarUnreadRefresh.ts", {
    react: host.react,
    "./CodevalancheAppIconBadge": { useCodevalancheUnreadConversationItems: () => null },
  })
  const reads: string[][] = []
  const lists: Record<string, { id: string }[]> = { shop: [{ id: "known" }] }
  let live: ReadonlySet<string> = new Set()
  const render = (enabled: boolean, ...running: string[]) => {
    // The sidebar hands over the same set until a run starts or ends.
    if ([...live].join() !== running.join()) live = new Set(running)
    host.render(() => useRefresh({
      enabled,
      liveRunKeys: live,
      conversationsByWorkspace: { ...lists },
      loadWorkspaceConversations: (ids: string[], options?: { force?: boolean }) => {
        assert.deepEqual(options, { force: true })
        reads.push([...ids])
      },
    }))
    return reads.splice(0)
  }
  const automation = "shop\u0000automation"

  assert.deepEqual(render(false, automation), [], "nothing is read before the lists may be")
  assert.deepEqual(render(true, "shop\u0000known", "unread-project\u0000any"), [], "a listed conversation, or a list still to come, needs no read")
  assert.deepEqual(render(true, "shop\u0000known", automation), [["shop"]])
  assert.deepEqual(render(true, automation), [], "one read for this run, even if the list still leaves it out")
  lists.shop = [{ id: "known" }, { id: "automation" }]
  assert.deepEqual(render(true, automation), [])
  assert.deepEqual(render(true), [])

  // The list's first read began before the automation opened its conversation.
  assert.deepEqual(render(true, "late\u0000automation"), [])
  lists.late = [{ id: "known" }]
  assert.deepEqual(render(true, "late\u0000automation"), [["late"]])
  assert.deepEqual(render(true, "late\u0000automation"), [])
})
