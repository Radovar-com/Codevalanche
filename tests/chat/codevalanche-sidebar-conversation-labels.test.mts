/**
 * f47 labels: the person puts fixed, coloured labels on a conversation card
 * from its menu (next to Snooze); they survive a restart and show as dots
 * after the title.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

import {
  CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS,
  CODEVALANCHE_STUDIO_CONVERSATION_LABELS,
  parseCodevalancheStudioSidebarOrganizerState,
  toggleSidebarConversationLabel,
  type CodevalancheStudioSidebarOrganizerState,
} from "../../app/studio/_components/codevalancheStudioSidebarOrganizerModel.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"

const base: CodevalancheStudioSidebarOrganizerState = { version: 1, projectView: "by-project", sortKey: "updated" } as CodevalancheStudioSidebarOrganizerState

test("f47 labels: a label goes on, a second keeps display order, a repeat takes it off", () => {
  let state = toggleSidebarConversationLabel(base, "w:c1", "idea")!
  state = toggleSidebarConversationLabel(state, "w:c1", "important")!
  assert.deepEqual(state.conversationLabels, { "w:c1": ["important", "idea"] })
  state = toggleSidebarConversationLabel(state, "w:c1", "idea")!
  state = toggleSidebarConversationLabel(state, "w:c1", "important")!
  assert.equal(state.conversationLabels, undefined)
})

test("f47 labels: they come back after a restart, unknown labels dropped", () => {
  const saved = JSON.stringify({ ...base, conversationLabels: { "w:c1": ["waiting", "bogus", "review", "waiting"], "w:c2": ["bogus"], nokey: ["idea"] } })
  const parsed = parseCodevalancheStudioSidebarOrganizerState(saved)
  assert.deepEqual(parsed?.conversationLabels, { "w:c1": ["review", "waiting"] })
})

test("f47 labels: both menus offer them next to Snooze, the card draws them, in every language", () => {
  const menu = fs.readFileSync("app/studio/_components/CodevalancheConversationOptionsMenu.tsx", "utf8")
  assert.match(menu, /\{input\.labels \? <CodevalancheConversationLabelsDropdownSub labels=\{input\.labels\} \/> : null\}/)
  assert.match(menu, /\{input\.labels \? <CodevalancheConversationLabelsContextSub labels=\{input\.labels\} \/> : null\}/)
  const card = fs.readFileSync("app/studio/_components/CodevalancheStudioSidebarCard.tsx", "utf8")
  assert.match(card, /\{input\.labels\?\.length \? <CodevalancheStudioSidebarCardLabels labels=\{input\.labels\} \/> : null\}/)
  const en = CODEVALANCHE_STUDIO_MESSAGES_EN as Record<string, string>
  const ro = CODEVALANCHE_STUDIO_MESSAGES_RO as Record<string, string>
  for (const label of CODEVALANCHE_STUDIO_CONVERSATION_LABELS) {
    assert.ok(en[CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS[label]], label)
    assert.ok(ro[CODEVALANCHE_STUDIO_CONVERSATION_LABEL_KEYS[label]], label)
  }
  assert.equal(ro["studio.sidebar.label.menu"], "Etichetă")
  // Outside a card (the Label menu) the --sb-* colours are not set: every dot falls back to a token globals.css defines.
  const css = fs.readFileSync("app/studio-sidebar-cards.css", "utf8")
  const globals = fs.readFileSync("app/globals.css", "utf8")
  for (const label of CODEVALANCHE_STUDIO_CONVERSATION_LABELS) {
    const fallback = css.match(new RegExp(String.raw`\.cv-sbc-label\[data-label="${label}"\] \{ background: var\(--sb-[a-z]+, var\((--ui-[a-z]+)\)\); \}`))?.[1]
    assert.ok(fallback && globals.includes(`${fallback}:`), `${label} needs a defined fallback colour`)
  }
})
