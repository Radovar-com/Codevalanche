import assert from "node:assert/strict"
import test from "node:test"

import {
  classifyComputerUseRiskyAction,
  classifyComputerUseRiskyActRequest,
} from "../../lib/desktop/computerUseRiskyActionClassifier.ts"
import {
  CODEVALANCHE_COMPUTER_USE_APPROVAL_METHOD,
  CODEVALANCHE_COMPUTER_USE_RISKY_ACTION_METHOD,
  createCodevalancheComputerUseConversationApprover,
} from "../../lib/desktop/codevalancheDesktopComputerUseConversationApproval.ts"
import {
  clearCodevalancheDesktopNativeApprovalsForTest,
  resolveCodevalancheDesktopNativeApproval,
} from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"

/** UPF 1.6: the conservative delete / send / pay classifier. */

const TREE = [
  "control=50032 name=\"Window\" enabled=true box=0,0,500,400 [index=1]",
  "  control=50000 name=\"Șterge\" enabled=true box=10,10,60,30 [index=2]",
  "  control=50000 name=\"Trimite\" enabled=true box=70,10,120,30 [index=3]",
  "  control=50000 name=\"Plătește acum\" enabled=true box=130,10,200,30 [index=4]",
  "  control=50000 name=\"Open\" enabled=true box=210,10,260,30 [index=5]",
  "  control=50000 name=\"Move to Recycle Bin\" enabled=true box=270,10,330,30 [index=6]",
  "  control=50000 name=\"Place order\" enabled=true box=340,10,400,30 [index=7]",
  "  control=50004 name=\"Search\" enabled=true box=10,50,490,390 [index=8]",
].join("\n")

const at = (x: number, y: number) => classifyComputerUseRiskyAction({ type: "click", x, y }, { accessibilityTree: TREE })

test("clicks are classified by the element under the pointer, Romanian diacritics included", () => {
  assert.equal(at(20, 20)?.category, "delete")
  assert.equal(at(80, 20)?.category, "send")
  assert.equal(at(150, 20)?.category, "pay")
  assert.equal(at(350, 20)?.category, "pay")
  assert.equal(at(280, 20)?.category, "delete")
  assert.equal(at(220, 20), null, "Open is not risky")
  assert.equal(at(100, 200), null, "a click into a search field is not risky")
  assert.equal(at(20, 20)?.target, "Șterge", "the question names the element")
})

test("invoke by index and a drag onto the recycle bin are classified too", () => {
  assert.equal(classifyComputerUseRiskyAction({ type: "invoke", elementIndex: 3 }, { accessibilityTree: TREE })?.category, "send")
  assert.equal(classifyComputerUseRiskyAction({ type: "invoke", elementIndex: 5 }, { accessibilityTree: TREE }), null)
  assert.equal(classifyComputerUseRiskyAction({ type: "drag", fromX: 220, fromY: 20, toX: 290, toY: 20 }, { accessibilityTree: TREE })?.category, "delete")
})

test("right and middle clicks only open menus and are not paused", () => {
  assert.equal(classifyComputerUseRiskyAction({ type: "click", x: 20, y: 20, button: "right" }, { accessibilityTree: TREE }), null)
})

test("with nothing known under the pointer, a click in a checkout or bank window is a payment", () => {
  assert.equal(classifyComputerUseRiskyAction({ type: "click", x: 1, y: 1 }, { windowTitle: "Checkout - Shop" })?.category, "pay")
  assert.equal(classifyComputerUseRiskyAction({ type: "click", x: 1, y: 1 }, { windowTitle: "Untitled - Notepad" }), null)
})

test("keys: Shift+Delete always, Delete outside text, Ctrl+Enter, Enter in a chat", () => {
  const editing = { focusedElement: "control=50004 name=\"Body\" enabled=true [index=9]" }
  const fileList = { focusedElement: "control=50007 name=\"report.docx\" enabled=true [index=9]", appDisplayName: "File Explorer" }
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["shift", "delete"] }, editing)?.category, "delete")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["delete"] }, editing), null, "Delete while editing text edits text")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["delete"] }, fileList)?.category, "delete")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["delete"] }, {})?.category, "delete", "unknown focus is asked")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["ctrl", "d"] }, fileList)?.category, "delete")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["ctrl", "enter"] }, editing)?.category, "send")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["enter"] }, { appDisplayName: "WhatsApp" })?.category, "send")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["enter"] }, { appDisplayName: "Notepad" }), null)
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["shift", "enter"] }, { appDisplayName: "WhatsApp" }), null, "Shift+Enter is a new line")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["enter"] }, {
    focusedElement: "control=50000 name=\"Send\" enabled=true [index=4]",
  })?.category, "send", "Enter on a focused Send button")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["ctrl", "s"] }, editing), null)
})

test("typed text counts only when it submits a line", () => {
  assert.equal(classifyComputerUseRiskyAction({ type: "type", text: "rm -rf build\n" }, {})?.category, "delete")
  assert.equal(classifyComputerUseRiskyAction({ type: "type", text: "Remove-Item -Recurse C:\\data\r\n" }, {})?.category, "delete")
  assert.equal(classifyComputerUseRiskyAction({ type: "type", text: "see you tomorrow\n" }, { appDisplayName: "Telegram" })?.category, "send")
  assert.equal(classifyComputerUseRiskyAction({ type: "type", text: "rm -rf build" }, {}), null, "not submitted")
  assert.equal(classifyComputerUseRiskyAction({ type: "type", text: "please delete the draft" }, { appDisplayName: "Slack" }), null)
  const verdict = classifyComputerUseRiskyAction({ type: "type", text: "secret 1234\n" }, { appDisplayName: "Slack", windowTitle: "general" })
  assert.equal(verdict?.category, "send")
  assert.doesNotMatch(JSON.stringify(verdict), /secret 1234/u, "typed text is never carried into the question")
})

test("an act request is risky when any of its actions is; scroll never is", () => {
  assert.equal(classifyComputerUseRiskyActRequest({ type: "act", actions: [
    { type: "scroll", x: 1, y: 1, deltaX: 0, deltaY: 3 },
    { type: "click", x: 80, y: 20 },
  ] }, { accessibilityTree: TREE })?.category, "send")
  assert.equal(classifyComputerUseRiskyActRequest({ type: "act", actions: [{ type: "scroll", x: 20, y: 20, deltaX: 0, deltaY: 3 }] }, { accessibilityTree: TREE }), null)
  assert.equal(classifyComputerUseRiskyActRequest({ type: "observe" }, { accessibilityTree: TREE }), null)
})

test("the conversation asks a risky action as its own question, and Always answers it once", async () => {
  clearCodevalancheDesktopNativeApprovalsForTest()
  const emitted: Array<{ approvalId: string; nativeRequest?: { method?: string; title?: string } }> = []
  const controller = new AbortController()
  const approver = createCodevalancheComputerUseConversationApprover({
    runId: "risky-conversation-run",
    harnessId: "claude-code",
    emit: { approvalRequested: (payload) => { emitted.push(payload as never) } },
    signal: controller.signal,
    newId: () => `id-${emitted.length}`,
  })
  const pending = approver({ appDisplayName: "Fixture Mail", controlTier: "full", riskyAction: { category: "send", target: "Send" } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0]!.nativeRequest?.method, CODEVALANCHE_COMPUTER_USE_RISKY_ACTION_METHOD)
  assert.notEqual(emitted[0]!.nativeRequest?.method, CODEVALANCHE_COMPUTER_USE_APPROVAL_METHOD)
  assert.match(emitted[0]!.nativeRequest?.title ?? "", /Send in Fixture Mail/u)
  assert.equal(resolveCodevalancheDesktopNativeApproval({
    runId: "risky-conversation-run",
    approvalId: emitted[0]!.approvalId,
    scope: "remote.execute",
    decision: "allow_session",
  }), true)
  assert.equal(await pending, "allow_once", "Always never becomes a remembered grant for an action")
  controller.abort()
})

test("an unnamed icon inside a Send button is read through the button around it", () => {
  const tree = [
    "control=50032 name=\"Compose\" enabled=true box=0,0,300,200 [index=1]",
    "  control=50000 name=\"Send\" enabled=true box=10,10,60,30 [index=2]",
    "    control=50006 name=\"\" enabled=true box=15,12,30,28 [index=3]",
  ].join("\n")
  assert.equal(classifyComputerUseRiskyAction({ type: "click", x: 20, y: 20 }, { accessibilityTree: tree })?.category, "send")
})

test("keys: a chord in one string and the native hosts' key aliases read like the split keys", () => {
  const editing = { focusedElement: "control=50004 name=\"Message body\" enabled=true box=10,40,390,290 [index=4]" }
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["ctrl+enter"] }, editing)?.category, "send")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["control_l", "return"] }, editing)?.category, "send")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["shift+delete"] }, editing)?.category, "delete")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["Shift_L+Del"] }, editing)?.category, "delete")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["win+backspace"] }, editing)?.category, "delete")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["alt_l+s"] }, { appDisplayName: "Outlook" })?.category, "send")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["shift+enter"] }, { appDisplayName: "WhatsApp" }), null, "Shift+Enter is still a new line")
  assert.equal(classifyComputerUseRiskyAction({ type: "press", keys: ["ctrl+a"] }, editing), null, "an ordinary chord is not asked")
})
