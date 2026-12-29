import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const source = readFileSync(new URL("../app/studio/_components/CodevalancheConversationOptionsMenu.tsx", import.meta.url), "utf8")

test("archiving a conversation navigates only when it is the open one, like delete", () => {
  const handlers = source.split("async function handleArchiveConversation()").slice(1)
  assert.equal(handlers.length, 1, "both row menus share one archive handler (useConversationActions)")
  for (const handler of handlers) {
    const body = handler.slice(0, handler.indexOf("async function handleDeleteConversation()"))
    assert.match(body, /isConversationOpenInRoute\(/u)
    const push = body.indexOf("router.push(")
    const guard = body.lastIndexOf("if (archivedTaskIsSelected)", push)
    assert.ok(push > 0 && guard > 0 && guard < push, "router.push sits behind the open-conversation check")
  }
  assert.equal((source.match(/isConversationOpenInRoute\(/gu) ?? []).length, 4, "helper, the question about unfinished work before both, and the shared archive and delete")
})

test("MENIURI-24n (M6): after archiving the open chat, the next one is never archived, deleted or the Coordinator", () => {
  const body = source.split("async function handleArchiveConversation()")[1]!.split("async function handleDeleteConversation()")[0]!
  assert.match(body, /conversation\.id !== archiveConversation\.id && !conversation\.archived && !conversation\.deletedAt && !conversation\.coordinatorIntent/u)
})

test("MENIURI-24n (M6): a closed card's Pin follows favorite mode in both menus", () => {
  const favorite = /studioT\(input\.favoriteMode \? isPinned \? "studio\.boards\.removeFavorite" : "studio\.boards\.addFavorite" : isPinned \? "studio\.remaining\.unpinChat" : "studio\.remaining\.pinChat"\)/gu
  assert.equal((source.match(favorite) ?? []).length, 2)
})
