import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  isCodevalancheDesktopHostCliUpdateProgressEvent,
  isCodevalancheDesktopHostCliUpdateRequest,
  isCodevalancheDesktopHostCliUpdateResult,
  isCodevalancheDesktopHostCliUpdateStateResult,
  isCodevalancheDesktopHostCliUpdateSubscribeRequest,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas.ts"

const FRAME = {
  schema: "codevalanche.desktop.cli-update-progress@2",
  cliId: "claude",
  operationId: "codevalanche.cli-update/claude/1",
  sequence: 1,
  phase: "updating",
  routeKind: "claude_native_self_update",
  beforeVersion: "1.2.3",
  afterVersion: null,
  pendingRestart: false,
  error: null,
  updatedAt: 1_772_000_000_000,
}

test("no reverted receipt is accepted for any CLI (owner, 11 Oct 2026: no revert anywhere)",()=>{
 for(const cliId of ["claude","gemini","kimi"]){const value={ok:true,outcome:"reverted",cliId,routeKind:`${cliId}_npm_global`,beforeVersion:"9.0.0",afterVersion:"1.0.0",pendingRestart:false};assert.equal(isCodevalancheDesktopHostCliUpdateResult(value),false);assert.equal(isCodevalancheDesktopHostCliUpdateResult({...value,outcome:"updated"}),false)}
 assert.equal(isCodevalancheDesktopHostCliUpdateResult({ok:true,outcome:"reverted",cliId:"claude",routeKind:"claude_native_self_update",beforeVersion:"9.0.0",afterVersion:"1.0.0",pendingRestart:false}),false)
 assert.equal(isCodevalancheDesktopHostCliUpdateResult({ok:true,outcome:"reverted",cliId:"codex",routeKind:"codevalanche_release",beforeVersion:"0.160.0",afterVersion:"0.156.1",pendingRestart:false}),false)
})

test("the request carries one CLI id and nothing else", () => {
  // Native updates belong to Claude and Codex. The other CLIs are user-managed.
  for (const cliId of ["claude", "codex"]) {
    assert.equal(isCodevalancheDesktopHostCliUpdateRequest({ cliId }), true, cliId)
  }
  for (const hostile of [
    { cliId: "cursor" },
    { cliId: "gemini" },
    { cliId: "kimi" },
    { cliId: "" },
    { cliId: "Claude" },
    { cliId: "claude", force: true },
    { cliId: "claude", executablePath: "C:\\evil.exe" },
    { cliId: ["claude"] },
    {},
    "claude",
    null,
    Object.assign(Object.create({ cliId: "claude" }), {}),
  ]) assert.equal(isCodevalancheDesktopHostCliUpdateRequest(hostile), false)
  assert.equal(isCodevalancheDesktopHostCliUpdateSubscribeRequest(undefined), true)
  assert.equal(isCodevalancheDesktopHostCliUpdateSubscribeRequest(null), false)
})

test("progress frames keep the exact eleven fields the publisher builds", () => {
  assert.equal(isCodevalancheDesktopHostCliUpdateProgressEvent(FRAME), true)
  assert.equal(isCodevalancheDesktopHostCliUpdateProgressEvent({
    ...FRAME,
    phase: "failed",
    error: "cli_update_npm_runtime_unavailable",
  }), true)
  for (const hostile of [
    { ...FRAME, schema: "codevalanche.desktop.cli-update-progress@1" },
    { ...FRAME, phase: "downloading" },
    { ...FRAME, routeKind: "npm" },
    { ...FRAME, sequence: 0 },
    { ...FRAME, operationId: "codevalanche.cli-update/claude/1 " },
    { ...FRAME, operationId: "x".repeat(129) },
    { ...FRAME, beforeVersion: "latest" },
    { ...FRAME, updatedAt: -1 },
    { ...FRAME, error: "x".repeat(161) },
    // an executable path has never crossed this channel and must not start
    { ...FRAME, executablePath: "C:\\Program Files\\claude.exe" },
    { ...FRAME, extra: null },
  ]) assert.equal(isCodevalancheDesktopHostCliUpdateProgressEvent(hostile), false)
})

test("getState treats null as a real answer and refuses an invented one", () => {
  assert.equal(isCodevalancheDesktopHostCliUpdateStateResult(null), true)
  assert.equal(isCodevalancheDesktopHostCliUpdateStateResult(FRAME), true)
  assert.equal(isCodevalancheDesktopHostCliUpdateStateResult({
    ok: false,
    error: "unauthorized_sender",
  }), true)
  for (const hostile of [
    undefined,
    {},
    { ok: false, error: "cli_update_not_runnable" },
    { ok: true },
    { ...FRAME, phase: "unknown" },
  ]) assert.equal(isCodevalancheDesktopHostCliUpdateStateResult(hostile), false)
})

test("update results bind outcome, CLI id and route kind to each other", () => {
  assert.equal(isCodevalancheDesktopHostCliUpdateResult({
    ok: true,
    outcome: "updated",
    cliId: "claude",
    routeKind: "claude_native_self_update",
    beforeVersion: "1.2.3",
    afterVersion: "1.3.0",
    pendingRestart: false,
  }), true)
  assert.equal(isCodevalancheDesktopHostCliUpdateResult({
    ok: true,
    outcome: "pending_restart",
    cliId: "codex",
    routeKind: "codevalanche_release",
    pendingRestart: true,
    stagedVersion: "0.1.40",
  }), true)
  // Claude Code installed by its official installer ends on its native self-update route.
  assert.equal(isCodevalancheDesktopHostCliUpdateResult({
    ok: true,
    outcome: "installed",
    cliId: "claude",
    routeKind: "claude_native_self_update",
    beforeVersion: null,
    afterVersion: "2.1.9",
    pendingRestart: false,
  }), true)
  // Codex from its official release replaces the program itself: an update, not a staged restart.
  assert.equal(isCodevalancheDesktopHostCliUpdateResult({
    ok: true,
    outcome: "updated",
    cliId: "codex",
    routeKind: "codex_release_update",
    beforeVersion: "0.160.0",
    afterVersion: "0.162.1",
    pendingRestart: false,
  }), true)
  assert.equal(isCodevalancheDesktopHostCliUpdateResult({ ok: false, error: "unauthorized_sender" }), true)
  assert.equal(isCodevalancheDesktopHostCliUpdateResult({ ok: false, error: "cli_update_not_runnable" }), true)
  for (const hostile of [
    // the release route belongs to codex alone, and it never claims a pending restart
    {
      ok: true,
      outcome: "updated",
      cliId: "claude",
      routeKind: "codex_release_update",
      beforeVersion: "1.2.3",
      afterVersion: "1.3.0",
      pendingRestart: false,
    },
    {
      ok: true,
      outcome: "updated",
      cliId: "codex",
      routeKind: "codex_release_update",
      beforeVersion: "0.160.0",
      afterVersion: "0.162.1",
      pendingRestart: true,
    },
    // codex never takes the claude route, and claude never stages a release
    {
      ok: true,
      outcome: "updated",
      cliId: "codex",
      routeKind: "claude_native_self_update",
      beforeVersion: "1.2.3",
      afterVersion: "1.3.0",
      pendingRestart: false,
    },
    {
      ok: true,
      outcome: "updated",
      cliId: "claude",
      routeKind: "codevalanche_release",
      beforeVersion: "1.2.3",
      afterVersion: "1.3.0",
      pendingRestart: false,
    },
    // an "updated" outcome that also claims a pending restart says two things
    {
      ok: true,
      outcome: "updated",
      cliId: "claude",
      routeKind: "claude_native_self_update",
      beforeVersion: "1.2.3",
      afterVersion: "1.3.0",
      pendingRestart: true,
    },
    {
      ok: true,
      outcome: "updated",
      cliId: "claude",
      routeKind: "claude_native_self_update",
      beforeVersion: "1.2.3",
      afterVersion: "not-a-version",
      pendingRestart: false,
    },
    { ok: false, error: "a b c" },
    { ok: false },
  ]) assert.equal(isCodevalancheDesktopHostCliUpdateResult(hostile), false)
})

test("the renderer consumer reads exactly the fields these schemas promise", () => {
  // Owner, 11 Oct 2026: the Claude-only wrapper left the panel with the Claude
  // update action, so the bridge result ("updated" | "pending_restart") is
  // narrowed in the panel's maintenance-actions module and rendered by the panel.
  const consumer = ["CodevalancheDesktopCliQualificationPanel.tsx", "codevalancheDesktopCliMaintenanceActions.ts"]
    .map((file) => fs.readFileSync(path.join(process.cwd(), "app", "studio", "settings", "_components", file), "utf8"))
    .join("\n")
  for (const field of [
    "beforeVersion",
    "afterVersion",
    "pendingRestart",
    "stagedVersion",
    "routeKind",
    "operationId",
    "sequence",
  ]) assert.ok(consumer.includes(field), `renderer never reads ${field}`)
  assert.ok(consumer.includes("\"pending_restart\""))
  assert.ok(consumer.includes("\"updated\""))
})
