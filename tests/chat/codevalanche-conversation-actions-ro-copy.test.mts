import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../helpers/localizedTexts.mts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const MENU = "app/studio/_components/CodevalancheConversationOptionsMenu.tsx"
const DIALOGS = "app/studio/_components/CodevalancheConversationOptionsDialogs.tsx"

test("both conversation menus show natural Romanian action labels", async () => {
  const source = await fs.readFile(path.join(ROOT, MENU), "utf8")
  // A menu writes an action once more for a conversation closed in its project, so each menu is read on its own.
  const [, dropdown = "", context = ""] = source.split(/^export function CodevalancheConversationOptions(?:Context)?Menu\(/mu)
  const menus = { "...": dropdown, "right-click": context }
  assert.ok(dropdown.includes("<DropdownMenuContent") && context.includes("<ContextMenu.Content"))
  const labels = {
    pinChat: "Fixează conversația",
    unpinChat: "Anulează fixarea conversației",
    renameChat: "Redenumește conversația",
    markAsRead: "Marchează ca citită",
    markAsUnread: "Marchează ca necitită",
    forkChat: "Ramifică conversația",
    archiveChat: "Arhivează conversația",
    deleteChat: "Șterge conversația",
  } as const

  // Owner, 26 Dec 2026: Fork stays beside the open conversation's title; a right-click is shorter.
  const besideTheTitleOnly = new Set(["forkChat"])
  for (const [name, expected] of Object.entries(labels)) {
    const key = `studio.remaining.${name}` as keyof typeof CODEVALANCHE_STUDIO_MESSAGES_RO
    assert.equal(CODEVALANCHE_STUDIO_MESSAGES_RO[key], expected, key)
    for (const [menu, body] of Object.entries(menus)) {
      const expectedThere = menu === "..." || !besideTheTitleOnly.has(name)
      assert.equal(body.includes(`studioT("${key}")`), expectedThere, `${key} in the ${menu} menu`)
    }
  }
})

test("Rename, Archive and Delete dialogs use Romanian copy", async () => {
  const source = await fs.readFile(path.join(ROOT, DIALOGS), "utf8")
  const labels = {
    "studio.remaining.renameConversation": "Redenumește conversația",
    "studio.remaining.giveThisConversationAClearNameForTheCurrentWorkspace": "Dă-i conversației un nume clar pentru proiectul curent.",
    "studio.controls.confirm.archiveChatTitle": "Arhivezi această conversație?",
    "studio.controls.confirm.archiveChatDescription": "Conversația dispare din lista principală. O poți restaura din Conversații arhivate.",
    "studio.controls.confirm.deleteChatTitle": "Ștergi această conversație?",
    "studio.controls.confirm.deleteChatDescription": "Nu se poate anula. Fișierele salvate în proiect rămân pe disc.",
  } as const

  for (const [key, expected] of Object.entries(labels)) {
    assert.equal(CODEVALANCHE_STUDIO_MESSAGES_RO[key as keyof typeof CODEVALANCHE_STUDIO_MESSAGES_RO], expected, key)
    assert.ok(source.includes(`studioT("${key}")`), `${key} must be used by the dialog`)
  }
  for (const key of ["studio.core.cancel", "studio.core.save", "studio.core.delete", "studio.controls.confirm.archive"]) {
    assert.ok(source.includes(`studioT("${key}")`), `${key} must be used by the dialog`)
  }
})
