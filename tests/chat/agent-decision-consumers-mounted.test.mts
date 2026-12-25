import assert from "node:assert/strict"
import test from "node:test"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { ApprovalRow } from "@/app/studio/_components/CodevalancheResponseTimelineRunRows"
  import { buildApprovalPart } from "@/app/studio/_components/codevalancheResponseTimelineModel"
  import { CodevalancheStudioCoordinatorAttention } from "@/app/studio/_components/CodevalancheStudioCoordinatorAttention"
  import { CodevalancheStudioProjectsAttentionBlock } from "@/app/studio/_components/CodevalancheStudioProjectsAttentionBlock"
  import { readProjectsAttentionView } from "@/lib/projects/codevalancheProjectsAttentionView"
  import { findCodevalancheAgentStudioPendingApproval } from "@/lib/agent/codevalancheAgentStudioPendingApproval"

  const input = (id, scope) => ({ kind: "approval", approvalId: id, scope, command: "example", cwd: "/example",
    runId: "run", risk: "benign", complete: true })
  const item = (id, scope) => ({ itemId: id, label: "Item " + id, requestRevision: 7, requestReceiptRef: id, itemRevision: 1,
    conversationId: id, threadId: id, status: "unresolved", requestEventRef: "native-request:run:7", request: input(id, scope) })
  const annotation = { blockRef: "b", messageId: "m", publicationReceiptRef: "p", conversationId: "coordinator" }
  const view = readProjectsAttentionView({ registryRevision: 1, materializationRevision: 1,
    blocks: [{ ...annotation, items: [item("first", "network"), null, item("unknown", "future"), item("valid", "terminal.exec")] }] })
  window.snapshot = { phase: "ready", view }
  window.calls = []
  function row(id, scope) {
    const event = { runId: "run", seq: 7, kind: "approval.requested", payload: { approvalId: id, scope,
      nativeRequest: { commandPreview: "example", denyReason: true, allowAlways: { scope: "session" } } } }
    const card = findCodevalancheAgentStudioPendingApproval({ pendingApprovalIds: [id], toolCalls: [] }, [event])
    return <div id={id}><ApprovalRow part={buildApprovalPart(card, null)} pendingAction={null} onRunAction={(_, run) => run()}
      onApproveOnce={() => window.calls.push("once")} onAlwaysAllow={() => window.calls.push("always")}
      onDeny={text => window.calls.push(text)} /></div>
  }
  function coordinator(id) {
    return <div id={"coordinator-" + id}><CodevalancheStudioCoordinatorAttention workspaceId="workspace"
      coordinatorConversationId="coordinator" sourceConversationId={id} itemId={id} cachedLabel="example"
      active onOpenConversation={() => window.calls.push("open")} /></div>
  }
  createRoot(document.getElementById("root")).render(<>
    {row("native_supabase_unknown", "future")}
    {row("known", "network")}
    <CodevalancheStudioProjectsAttentionBlock annotation={annotation} workspaceId="workspace" conversationId="coordinator" />
    {coordinator("unknown")}
    {coordinator("valid")}
  </>)
  window.__ready = true
`

test("mixed chat and project requests expose no grant or shortcut for an unsupported scope", async t => {
  const unsupported = CODEVALANCHE_SETTINGS_MESSAGES_EN["settings.voice.status.notSupported"]
  assert.equal(typeof unsupported, "string")
  const script = await buildCodevalancheChromiumBundle({ entry,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/link": "const React=require('react'); exports.__esModule=true; exports.default=props=>React.createElement('a',props);",
      "next/navigation": "exports.useRouter=()=>({});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null;",
      mermaid: "exports.__esModule=true;exports.default={};",
    },
    stubsByModule: {
      "lib/codevalanche/session/codevalancheSessionStore": "exports.subscribeToCodevalancheSession=()=>()=>{};",
      "lib/desktop/notifications/notificationStateRead": "exports.notificationSessionScope=()=>'fixture';",
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheSettingsLocalization": `exports.translateCodevalancheSettings=key=>key==="settings.voice.status.notSupported" ? ${JSON.stringify(unsupported)} : key;`,
      "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>null;",
      "app/studio/_components/codevalancheStudioProjectsNavigation": "exports.useCodevalancheStudioProjectsNavigation=()=>null;",
      "app/studio/_components/useCodevalancheStudioProjectsAttention": `
        const store={subscribe:()=>()=>{},getSnapshot:()=>window.snapshot,refresh:async()=>{window.calls.push("refresh")}};
        exports.useCodevalancheStudioProjectsAttentionStore=()=>store;
        exports.useCodevalancheStudioProjectsAttentionDiscovery=()=>({ discovery:null, unavailable:false, sessionScope:"fixture" });`,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const unknown = page.locator("#native_supabase_unknown")
  await unknown.getByRole("status").waitFor()
  for (const card of [unknown, page.locator("#coordinator-unknown"), page.locator('[data-attention-item-id="unknown"]')]) {
    assert.equal(await card.getByRole("status").filter({ hasText: String(unsupported) }).count(), 1)
    assert.equal(await card.locator("button, a, input").count(), 0)
    await card.dispatchEvent("keydown", { key: "Enter", ctrlKey: true })
    await card.dispatchEvent("keydown", { key: "Escape" })
  }
  assert.equal(await page.locator("#coordinator-valid button").count(), 2)
  const block = page.getByTestId("projects-attention-block")
  assert.equal(await block.getByRole("listitem").count(), 4)
  assert.equal(await block.getByRole("link").count(), 2)
  const calls = () => page.evaluate(() => Reflect.get(window, "calls"))
  assert.deepEqual(await calls(), [])
  const known = page.locator("#known")
  await known.getByTestId("playlist-approval-allow-once").click()
  assert.deepEqual(await calls(), ["once"])
  await known.getByTestId("playlist-approval-deny-once").click()
  const reason = "😀".repeat(operationContracts["runs.approve"].policy.limits.denyReason.value)
  const field = known.getByTestId("codevalanche-approval-deny-reason")
  await field.fill(reason + "x")
  assert.equal(await field.inputValue(), reason)
  await known.getByTestId("codevalanche-approval-deny-confirm").click()
  assert.deepEqual(await calls(), ["once", reason])
  await page.evaluate(() => {
    window.fetch = async (target, init) => {
      Reflect.get(window, "calls").push([String(target), init?.method])
      return Response.json({ok:false, runId:"run", error:"native_request_timeout", requestId:"fixture"})
    }
  })
  await page.locator("#coordinator-valid button").last().click()
  await page.locator("#coordinator-valid").getByText(String(CODEVALANCHE_STUDIO_MESSAGES_EN["studio.composer.steer.unconfirmed"]), {exact:true}).waitFor()
  assert.deepEqual(await calls(), ["once", reason, ["/api/codevalanche-desktop/agent/runs/run/approve","POST"], "refresh"])
  assert.deepEqual(errors, [])
})
