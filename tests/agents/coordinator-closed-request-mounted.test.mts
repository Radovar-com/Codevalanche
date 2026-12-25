import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { readCodevalancheStudioClosedRequest } from "../../app/studio/_components/codevalancheStudioClosedRequest.ts"
import { drainCodevalancheDesktopShellInbox, readCodevalancheDesktopShellRequestRef } from "../../lib/desktop/codevalancheDesktopQuickAsk.ts"
import { codevalancheNotificationChoicePatch, readCodevalancheNotificationChoice } from "../../lib/desktop/codevalancheNotificationChoice.ts"

// F06 (23 Dec 2026): a link to a question opens that question, or says that it closed; never the next one.
const decision = (requestRef: string, state: string, action: string | null, endedAtMs: number | null) => ({ decisionId: requestRef, requestRef, state, endedAtMs,
  outcome: action ? { action, atMs: endedAtMs } : null, author: { kind: "worker", title: "Pay" }, destination: { conversationId: "chat-pay", runId: "r1", agentId: "a1" } })
const overview = { coordinatorConversationId: "coord", tasks: [{ assignmentId: "a1", conversationId: "chat-pay", ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" } },
  { assignmentId: "a2", conversationId: "chat-logo", ownerStatus: { group: "working" } }],
  ownerDecisions: { open: 1, items: [decision("ap_1", "resolved", "denied", 5), decision("ap_2", "open", null, null), decision("q_1", "expired", "expired", 7)] } } as never
const closed = (ref: string, conversationId = "chat-pay") => readCodevalancheStudioClosedRequest({ workspaceId: "w1", conversationId, ref }, overview)

test("only a request that ended is called closed, with how it ended", () => {
  assert.deepEqual(closed("run-decision:approval:ap_1"), { outcome: "denied" })
  assert.deepEqual(closed("run-decision:question:q_1"), { outcome: "expired" })
  assert.equal(closed("run-decision:approval:ap_2"), null, "open: its card is only late")
  assert.equal(closed("run-decision:approval:unknown"), null, "the agent still waits for something the link cannot name")
  assert.deepEqual(closed("run-decision:approval:unknown", "chat-logo"), { outcome: null })
  assert.equal(closed("run-decision:approval:unknown", "chat-by-hand"), null, "nothing is recorded about a thread that is no task")
  assert.equal(closed("task-decision:a1:accept_or_send_back"), null)
  assert.deepEqual(closed("task-decision:a1:ready_to_merge"), { outcome: null }, "the need it was about is over")
})

test("a request the agent still waits on is not called closed, whatever its record says", () => {
  const waits = (approvalId: string) => readCodevalancheStudioClosedRequest({ workspaceId: "w1", conversationId: "chat-pay", ref: "run-decision:approval:ap_1" }, { ...overview as object,
    tasks: [{ assignmentId: "a1", conversationId: "chat-pay", attentionItems: [{ status: "unresolved", request: { kind: "approval", approvalId } }] }] } as never)
  assert.equal(waits("ap_1"), null)
  assert.deepEqual(waits("ap_9"), { outcome: "denied" }, "it waits for another one")
})

/** Whether the Studio opens a link the shell hands it. */
const opens = (href: string) => drainCodevalancheDesktopShellInbox({ __codevalancheDesktopInbox: [{ kind: "open", href }] }).length === 1

test("a notification's link names its request and nothing else", () => {
  const chat = "/studio?workspaceId=w1&conversationId=chat-pay"
  const href = `${chat}#projects-native-request-run-decision%3Aapproval%3Aap%5F1`
  assert.equal(opens(chat), true)
  assert.equal(opens(href), true)
  assert.equal(readCodevalancheDesktopShellRequestRef(href), "run-decision:approval:ap_1")
  for (const bad of [`${chat}#approve`, `${chat}#`, `${href}#x`, `${chat}#projects-native-request-run-decision%3Aapproval%3Aa%2Fb`]) assert.equal(opens(bad), false, bad)
})

test("the three notification choices write the settings that exist and are read back", () => {
  const start = { approvalRequests: "always", agentFinished: "unfocused", failures: "always", systemNotifications: true } as const
  assert.equal(readCodevalancheNotificationChoice(start), "final")
  for (const choice of ["needed", "final", "none"] as const) {
    assert.equal(readCodevalancheNotificationChoice({ ...start, approvalRequests: "never", ...codevalancheNotificationChoicePatch(choice) }), choice)
  }
  assert.equal(readCodevalancheNotificationChoice({ ...start, failures: "never" }), "custom")
})

test("the conversation stays open and says the question closed, until another link or Close", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioAgentWindowCoordinator": `exports.useCodevalancheStudioAgentWindowCoordinator=()=>({workspaceId:"w1",conversationId:"coord",overview:${JSON.stringify(overview)}})`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioClosedRequestNotice as Notice} from '@/app/studio/_components/CodevalancheStudioClosedRequestNotice';
      import {followCodevalancheStudioRequestAnchor,followCodevalancheStudioRequestLink} from '@/app/studio/_components/codevalancheStudioRequestAnchor';
      window.__follow=ref=>followCodevalancheStudioRequestAnchor({workspaceId:'w1',conversationId:'chat-pay',requestEventRef:ref,timeoutMs:50});
      window.__link=followCodevalancheStudioRequestLink;
      createRoot(document.getElementById('root')).render(<main data-codevalanche-chat-workspace="w1" data-codevalanche-chat-conversation="chat-pay">
        <div data-run-decision-ref="run-decision:approval:ap_2">Next request</div><div data-message-id="message:desktop-run-assistant:run_3">Saved answer</div><Notice conversationId="chat-pay"/><Notice conversationId="chat-logo"/></main>);window.__ready=true;
    `,
  }))
  page.setDefaultTimeout(5_000)
  const follow = (ref: string) => page.evaluate(value => { (window as any).__follow(value) }, ref)
  await follow("run-decision:approval:ap_1")
  const notice = page.getByTestId("closed-request")
  await notice.waitFor()
  assert.match(await notice.innerText(), /The question closed in the meantime\. It was denied\./)
  assert.equal(await notice.count(), 1, "only in its own conversation")
  assert.equal(await page.evaluate(() => document.activeElement?.textContent === "Next request"), false, "never the next request")
  // Its card comes after all: the notice goes, and the focus is not taken.
  await page.evaluate(() => { const card = document.createElement("div"); card.dataset.runDecisionRef = "run-decision:approval:ap_1"; card.textContent = "Late card"; document.querySelector("main")!.append(card) })
  await notice.waitFor({ state: "detached" })
  assert.equal(await page.evaluate(() => document.activeElement?.textContent === "Late card"), false)
  await follow("run-decision:approval:ap_2")
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Next request")
  // A desktop link: with no request it leaves the focus alone; with one it shows that request.
  await page.evaluate(() => { (document.activeElement as HTMLElement).blur(); (window as any).__link("/studio?workspaceId=w1&conversationId=chat-pay") })
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true)
  await page.evaluate(() => { (window as any).__link("/studio?workspaceId=w1&conversationId=chat-pay#projects-native-request-run-decision%3Aapproval%3Aap_2") })
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Next request")
  // A message is saved under its own id and drawn under the entry's.
  await follow("message:desktop-run-assistant:run_3")
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Saved answer")
  assert.deepEqual(errors, [])
})
