import assert from "node:assert/strict"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import {
  CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS,
  recordCodevalancheWorkspaceNativeComputerUseSession,
} from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"

test("the approval line says what is about to happen and never echoes typed text", () => {
  const english = createCodevalancheTranslator("en")
  assert.equal(
    english.t("studio.core.computerUseActionRightClick", { x: "120", y: "48" }),
    "Right click at (120, 48) in this window",
  )
  // Coordinates travel as strings: a number placeholder is rendered through
  // Intl.NumberFormat, which turns the pixel column 1024 into "1,024".
  assert.equal(
    english.t("studio.core.computerUseActionClick", { x: "1024", y: "768" }),
    "Click at (1024, 768) in this window",
  )
  // The line has room for the number of characters, never for the characters.
  assert.equal(
    english.t("studio.core.computerUseActionType", { count: 27 }),
    "Type 27 characters into the focused field",
  )
})

test("every Computer Use action line is translated, not English on a translated card", () => {
  // The approval card is localized around this row: a Romanian question above
  // it, Romanian buttons below it. A raw English sentence stored in the session
  // registry was the one line on that card the reader could not use, and no
  // gate caught it - the .tsx copy scanner does not walk lib/desktop.
  const english = createCodevalancheTranslator("en")
  const romanian = createCodevalancheTranslator("ro")
  assert.ok(CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS.length >= 16)
  for (const key of CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS) {
    assert.equal(english.has(key), true, `en is missing ${key}`)
    assert.equal(romanian.has(key), true, `ro is missing ${key}`)
    const values = { x: "10", y: "20", fromX: "1", fromY: "2", toX: "3", toY: "4", keys: "ctrl+s", count: 3 }
    const englishForm = english.t(key, values)
    const romanianForm = romanian.t(key, values)
    assert.notEqual(englishForm, key, `en renders ${key} as its own identifier`)
    assert.notEqual(romanianForm, key, `ro renders ${key} as its own identifier`)
    assert.notEqual(romanianForm, englishForm, `${key} was never translated into Romanian`)
    assert.doesNotMatch(romanianForm, /\{[a-zA-Z]+\}/u, `${key} left a placeholder unfilled in ro`)
  }
})

test("the session registry refuses an action line it cannot translate", () => {
  const recorded = recordCodevalancheWorkspaceNativeComputerUseSession({
    workspaceId: "workspace-action-key",
    sessionId: "session-action-key",
    status: "acting",
    appId: "app-1",
    appDisplayName: "Notepad",
    controlTier: "full",
    targetId: "window-1",
    targetTitle: "Untitled",
    // A key that is not in the declared set would render as its own identifier
    // on the card, so it is dropped rather than shown.
    action: { key: "studio.core.somethingNobodyDeclared" } as never,
    pendingDecision: null,
    failure: null,
  })
  assert.equal(recorded.action, null)

  const kept = recordCodevalancheWorkspaceNativeComputerUseSession({
    workspaceId: "workspace-action-key",
    sessionId: "session-action-key",
    status: "acting",
    appId: "app-1",
    appDisplayName: "Notepad",
    controlTier: "full",
    targetId: "window-1",
    targetTitle: "Untitled",
    action: { key: "studio.core.computerUseActionClick", params: { x: "10", y: "20" } },
    pendingDecision: null,
    failure: null,
  })
  assert.deepEqual(kept.action, {
    key: "studio.core.computerUseActionClick",
    params: { x: "10", y: "20" },
  })
})
