import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"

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

  for (const [name, expected] of Object.entries(labels)) {
    const key = `studio.remaining.${name}` as keyof typeof CODEVALANCHE_STUDIO_MESSAGES_RO
    assert.equal(CODEVALANCHE_STUDIO_MESSAGES_RO[key], expected, key)
    for (const [menu, body] of Object.entries(menus)) assert.ok(body.includes(`studioT("${key}")`), `${key} must serve the ${menu} menu`)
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
    "studio.controls.confirm.deleteChatDescription": "Conversația, mesajele și atașamentele ei sunt scoase din istoricul propriu al Codevalanche. Nu se poate anula. Codevalanche șterge doar copiile locale ale sesiunilor Claude Code și Codex pe care le poate identifica drept proprii. Istoricul extern și copiile de siguranță mai vechi pot păstra conversațiile șterse. Fișierele salvate în proiect rămân pe disc.",
  } as const

  for (const [key, expected] of Object.entries(labels)) {
    assert.equal(CODEVALANCHE_STUDIO_MESSAGES_RO[key as keyof typeof CODEVALANCHE_STUDIO_MESSAGES_RO], expected, key)
    assert.ok(source.includes(`studioT("${key}")`), `${key} must be used by the dialog`)
  }
  for (const key of ["studio.core.cancel", "studio.core.save", "studio.core.delete", "studio.controls.confirm.archive"]) {
    assert.ok(source.includes(`studioT("${key}")`), `${key} must be used by the dialog`)
  }
})
