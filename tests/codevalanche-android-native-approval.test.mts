import assert from "node:assert/strict"
import test from "node:test"
import { resolveCodevalancheDesktopNativeApproval, hasCodevalancheDesktopNativeApprovalWaiter } from "../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import * as approval from "./_helpers/codevalancheAndroidApproval.ts"

test("Android asks through the live native approval broker and only returns a proof after a real decision", async () => {
  assert.ok(approval, "native Android approval adapter missing")
  const prompts: Record<string, unknown>[] = []
  const approve = approval.createAndroidConversationApprover({ runId: "run", harnessId: "codex", signal: new AbortController().signal, title: async () => "Android · Tap", emit: { approvalRequested: request => { prompts.push(request); queueMicrotask(() => { assert.equal(hasCodevalancheDesktopNativeApprovalWaiter({ runId: "run", approvalId: request.approvalId, scope: request.scope }), true); assert.equal(resolveCodevalancheDesktopNativeApproval({ runId: "run", approvalId: request.approvalId, scope: request.scope, decision: "allow_once" }), true) }) } } })
  const proof = await approve({ action: "tap", x: 1, y: 2 })
  assert.equal(proof.approvalId, prompts[0].approvalId); assert.equal(prompts[0].scope, "remote.execute")
  assert.equal((prompts[0].nativeRequest as Record<string, unknown>).method, "android_device.tap")
})
test("Android APK approval uses terminal scope, denial refuses and cancellation leaves no live waiter", async () => {
  assert.ok(approval)
  let observed = ""
  const controller = new AbortController()
  const approve = approval.createAndroidConversationApprover({ runId: "deny-run", harnessId: "claude-code", signal: controller.signal, title: async () => "Android · Install APK", emit: { approvalRequested: request => { observed = request.approvalId; assert.equal(request.scope, "terminal.exec"); queueMicrotask(() => resolveCodevalancheDesktopNativeApproval({ runId: "deny-run", approvalId: request.approvalId, scope: request.scope, decision: "deny" })) } } })
  await assert.rejects(approve({ action: "install", apk: "app.apk" }), /android\.permission/)
  assert.equal(hasCodevalancheDesktopNativeApprovalWaiter({ runId: "deny-run", approvalId: observed, scope: "terminal.exec" }), false)
  controller.abort(); await assert.rejects(approve({ action: "launch", component: "com.app/.Main" }))
})

test("Android preview resolver preserves the native run binding and remains inactive for restricted runs", async () => {
  assert.ok(approval)
  assert.equal(typeof approval.resolveAndroidPreviewHost, "function")
  const calls: Record<string, unknown>[] = []
  const resolve = async (binding: Record<string, unknown>) => { calls.push(binding); return undefined }
  const context = {
    runId: "bound-run", workspaceId: "bound-workspace", workspaceRoot: process.cwd(),
    harnessId: "codex" as const, signal: new AbortController().signal,
    emit: { approvalRequested: () => assert.fail("resolving a host must not itself request approval") },
  }
  await approval.resolveAndroidPreviewHost(resolve, context, { ...context, enabled: false })
  assert.equal(calls.length, 0)
  await approval.resolveAndroidPreviewHost(resolve, context, context)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].runId, context.runId)
  assert.equal(calls[0].workspaceId, context.workspaceId)
  assert.equal(calls[0].workspaceRoot, context.workspaceRoot)
  assert.equal(typeof calls[0].approveAndroid, "function")
})
