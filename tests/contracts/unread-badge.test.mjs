import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { HookFixture } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import * as replies from "../../app/studio/_components/codevalancheStudioActivityReplies.ts"
import { checkedPanel, panelSource } from "../../scripts/contracts/generate-panel-reads.mjs"

const file = "app/studio/_components/CodevalancheAppIconBadge.tsx"
const row = { workspaceId: "work x", conversationId: "a/+", workspaceName: "Workspace", title: "Test", updatedAt: "now",
  lastActivityId: "activity", lastActivityOrder: null, href: "/studio?workspaceId=work%20x&conversationId=a%2F%2B" }
const page = { ok: true, unreadCount: 1, items: [row] }

function watch(t) {
  const values = [], results = [], paths = []
  let current, wake
  const stop = () => {}
  const fixture = new HookFixture().load(file, ["CodevalancheAppIconBadgeProvider", "unreadItemsKey", "unreadReportKey"], {
    ...replies, UnreadContext: { Provider: "context" }, UnreadItemsContext: { Provider: "items" },
    window: new EventTarget(), selectCodevalancheSeenUnreadItems: () => [], CodevalancheStudioError: Error,
    createNativeBadgeUpdater: () => count => values.push(count),
    getStateNotificationClient: () => ({ healthy: () => false, reportRead: (_, ok) => results.push(ok) }),
    observeWithStateNotifications: () => stop,
    observeConversationChangesAcrossWindows: () => stop,
    subscribeToCodevalancheWake: handler => { wake = handler; return stop },
    requestCodevalancheRoute: async path => { paths.push(path); return current() },
  })
  fixture.render({})
  t.after(() => fixture.unmount())
  return {
    values, results, paths,
    async scan(body, status = 200, late = false) {
      const controller = new AbortController()
      current = () => {
        if (late) controller.abort()
        return Response.json(body, { status })
      }
      await wake({ signal: controller.signal })
      fixture.render()
      return fixture.tree.props.children.props.value
    },
  }
}

for (const [label, change, status, late] of [
  ["accepted only", { items: [], unreadCount: 0 }, 202],
  ["partial", { items: [], unreadCount: 0 }, 206],
  ["late reply after cancellation", { items: [], unreadCount: 0 }, 200, true],
  ["error in body", { error: "unavailable" }],
  ["different project", { workspaceId: "other" }],
  ["foreign conversation address", { items: [{ ...row, href: "/studio?workspaceId=work&conversationId=b" }] }],
  ["missing activity", { items: [{ ...row, lastActivityId: null }] }],
  ["missing order", { items: [{ ...row, lastActivityOrder: undefined }] }],
  ["invalid order", { items: [{ ...row, lastActivityOrder: 1 }] }],
  ["miscount", { unreadCount: 2 }],
]) test("the unread badge retains its last valid report after " + label, async t => {
  const badge = watch(t)
  assert.deepEqual(await badge.scan(page), [row])
  assert.deepEqual(await badge.scan({ ...page, ...change }, status, late), [row])
  assert.deepEqual(badge.values, [1])
  assert.deepEqual(badge.results, [true, false])
  assert.deepEqual(await badge.scan({ ok: true, items: [], unreadCount: 0 }), [])
  assert.deepEqual(badge.values, [1, 0])
  assert.deepEqual(badge.paths, Array(3).fill("/api/codevalanche/unread-notifications"))
})

test("a repeated unread row counts once and keeps its neighbours", async t => {
  const badge = watch(t)
  const other = { ...row, conversationId: "b", href: "/studio?workspaceId=work%20x&conversationId=b" }
  assert.deepEqual(await badge.scan({ ...page, items: [row, other, row], unreadCount: 3 }), [row, other])
  assert.deepEqual(badge.values, [2])
  assert.deepEqual(badge.results, [true])
})

test("a Rust unread row cannot silently change its identity, link or count", () => {
  const read = path => readFileSync(path, "utf8").replaceAll("\r", "")
  const source = checkedPanel(read)
  const mutations = [
    read => { read.path += "/other" },
    read => { read.response.properties.unreadCount.type = "boolean" },
    read => { read.response.properties.items.type = "string" },
    ...Object.keys(source.unread.response.properties.items.items.properties).map(key => read => {
      const row = read.response.properties.items.items
      row.properties[key + "Changed"] = row.properties[key]
      delete row.properties[key]
      row.required = row.required.map(name => name === key ? key + "Changed" : name)
    }),
    read => { read.response.properties.items.items.properties.lastActivityOrder.type = "integer" },
    read => { read.response.properties.items.items.required.pop() },
    read => { read.status = 206 },
  ]
  for (const change of mutations) {
    const next = structuredClone(source)
    change(next.unread)
    assert.throws(() => checkedPanel(path => path === panelSource ? JSON.stringify(next) : read(path)), /^Error: Activity replies:/u)
  }
})
