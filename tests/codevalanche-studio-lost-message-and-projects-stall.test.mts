/**
 * A message that really did not get through stays as the person's bubble
 * with "Didn't get through." and Send again (owner mockup, 24 Oct 2026,
 * point 5), and a Projects thread whose message ran out of tries says so on
 * its overview row, in plain words, with no button that cannot act (P15).
 */
import assert from "node:assert/strict"
import test from "node:test"

import "./helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO as RO } from "../lib/localization/bundles/roStudio.ts"
import { createCodevalancheTranslator } from "../lib/localization/codevalancheLocaleMessages.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../lib/localization/codevalancheLocaleCatalog.ts"
import { presentCodevalancheStudioMidRunLost } from "../app/studio/_components/codevalancheStudioMidRunMessageModel.ts"
import {
  keepAgentChatLostFollowUp,
  readAgentChatLostFollowUps,
  registerAgentChatLostFollowUpDoor,
  sendAgentChatLostFollowUpAgain,
  subscribeAgentChatLostFollowUps,
  type AgentChatLostFollowUpSend,
} from "../app/studio/_components/containers/agentChatLostFollowUps.ts"
import { buildStudioChatConversationKey } from "../app/studio/_components/containers/studioConversationChatState.ts"

const send = (sentMessage: string): AgentChatLostFollowUpSend => ({
  sentMessage, reason: "run_starting", retryOf: null, fastModeSubmission: null, capturedAt: "2026-10-24T10:00:00.000Z", executionContext: undefined,
})

test("a lost message reads 'Didn't get through.' with Send again, in the owner's words", () => {
  const lost = presentCodevalancheStudioMidRunLost()
  assert.equal(lost.phase, "lost")
  assert.equal(lost.line, EN["studio.midRun.notDelivered"])
  assert.equal(lost.action, "send_again")
  assert.equal(lost.canEdit, false)
  assert.equal(`${RO["studio.midRun.notDelivered"]} ${RO["studio.composer.steer.sendAgain"]}`, "Nu a ajuns. Trimite din nou")
})

test("a lost message stays in its own conversation, words untouched, until Send again hands it to the current door", () => {
  const conversationKey = buildStudioChatConversationKey("ws-lost", "conv-lost")
  let notified = 0
  const unsubscribe = subscribeAgentChatLostFollowUps(() => { notified += 1 })
  const item = keepAgentChatLostFollowUp({ conversationKey, words: "  keep these exact words  ", send: send("  keep these exact words  ") })
  assert.ok(item)
  assert.equal(keepAgentChatLostFollowUp({ conversationKey, words: "   ", send: send("   ") }), null, "nothing to show for no words")
  assert.deepEqual(readAgentChatLostFollowUps("ws-lost", "conv-lost").map((row) => row.words), ["  keep these exact words  "])
  assert.equal(readAgentChatLostFollowUps("ws-lost", "other").length, 0, "never in another conversation")
  assert.equal(notified, 1)

  // No door (the conversation is not open): the bubble stays.
  assert.equal(sendAgentChatLostFollowUpAgain(item.id), false)
  assert.equal(readAgentChatLostFollowUps("ws-lost", "conv-lost").length, 1)

  const sent: AgentChatLostFollowUpSend[] = []
  registerAgentChatLostFollowUpDoor(conversationKey, () => { throw new Error("an older render's door is never used") })
  registerAgentChatLostFollowUpDoor(conversationKey, (payload) => { sent.push(payload) })
  assert.equal(sendAgentChatLostFollowUpAgain(item.id), true)
  assert.deepEqual(sent, [item.send], "the same words, the way they went the first time")
  assert.equal(readAgentChatLostFollowUps("ws-lost", "conv-lost").length, 0, "the bubble leaves; refused again it comes back as a new one")
  assert.equal(sendAgentChatLostFollowUpAgain(item.id), false, "sent once")
  unsubscribe()
})

test("every new line is translated in every locale", () => {
  const keys = ["studio.midRun.notDelivered", "studio.projects.stalled.title", "studio.projects.stalled.reason.exhausted",
    "studio.projects.stalled.reason.busy", "studio.projects.stalled.reason.hostUnavailable", "studio.projects.stalled.reason.conversationUnavailable",
    "studio.projects.stalled.reason.earlierPending", "studio.projects.stalled.reason.sourceChanged", "studio.projects.stalled.reason.unknown"] as const
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const t = createCodevalancheTranslator(locale).t
    for (const key of keys) {
      const text = t(key)
      assert.ok(text && text !== key, `${locale} has ${key}`)
      if (locale !== "en") assert.notEqual(text, EN[key], `${locale} must not fall back to English for ${key}`)
    }
  }
})
