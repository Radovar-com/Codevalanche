/**
 * A message waiting in the background queue after the person's Codevalanche
 * session ended was silent: the native queue refuses to send without a session
 * (authenticated_session_expired / authenticated_session_required) and writes
 * nothing, so the row looked like any message still in line. It now says why
 * it waits and offers Sign in; once signed in, the queue's next wakeup sends it.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import "./helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO as RO } from "../lib/localization/bundles/roStudio.ts"
import { presentCodevalancheStudioMidRunQueuedRow } from "../app/studio/_components/codevalancheStudioMidRunMessageModel.ts"

test("a waiting message says it waits for sign-in, and offers Sign in, only while signed out", () => {
  const signedOut = presentCodevalancheStudioMidRunQueuedRow({ state: "queued", firstHeld: true, canRetry: true, signInRequired: true })
  assert.equal(signedOut.phase, "held")
  assert.equal(signedOut.faded, true)
  assert.equal(signedOut.action, "sign_in")
  assert.equal(signedOut.line, EN["studio.queue.waitingSignIn"])
  assert.equal(signedOut.canEdit, true, "it has not left, so it can still be changed")

  const signedIn = presentCodevalancheStudioMidRunQueuedRow({ state: "queued", firstHeld: true, canRetry: true, signInRequired: false })
  assert.equal(signedIn.line, EN["studio.core.queuedFollowUpStateQueued"], "back in: it is Queued again (mandate A2)")
  assert.equal(signedIn.action, null, "back in: nothing to press, it leaves on its own")

  const blocked = presentCodevalancheStudioMidRunQueuedRow({ state: "blocked", firstHeld: false, canRetry: true, blockedReason: "Waits for the folder", signInRequired: true })
  assert.equal(blocked.line, "Waits for the folder", "a row with its own reason keeps it")
})

test("the sentence is plain and translated", () => {
  assert.match(EN["studio.queue.waitingSignIn"], /signed out/i)
  assert.match(EN["studio.queue.waitingSignIn"], /sign in/i)
  assert.notEqual(RO["studio.queue.waitingSignIn"], EN["studio.queue.waitingSignIn"])
})

test("the conversation's queued rows read the session and send Sign in to the account entry", () => {
  const source = readFileSync(new URL("../app/studio/_components/CodevalancheStudioMidRunMessage.tsx", import.meta.url), "utf8")
  assert.match(source, /useCodevalancheSessionSelector\(\(snapshot\) => snapshot\.status === "expired" \|\| snapshot\.status === "revoked" \|\| snapshot\.status === "signed-out"\)/)
  assert.match(source, /signInRequired/)
  assert.match(source, /requestCodevalancheAccountEntry\("signin"\)/)
})
