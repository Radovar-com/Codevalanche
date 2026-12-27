import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { overlayFields } from "../../lib/generated/contracts/desktop-display-bounds.ts"
import { tabFields } from "../../lib/generated/contracts/desktop-host/tab-replies.ts"

type Captured = Record<string, { command?: string; args?: { request?: object } }>
const harness = fileURLToPath(new URL("../../desktop/src-tauri/tests/bridge_execution_harness.mjs", import.meta.url))
const { methods } = JSON.parse(execFileSync(process.execPath, [harness], { encoding: "utf8" })) as { methods: Captured }

/** What the bridge puts on the wire for one shell command. */
function sent(command: string): string[] {
  const call = Object.values(methods).find(method => method.command === command)
  assert.ok(call?.args?.request, `the bridge never asks for ${command}`)
  return Object.keys(call.args.request)
}

test("the bridge names every tab field the way the shell reads it", () => {
  for (const [name, { required, optional }] of Object.entries(tabFields)) {
    const keys = sent(`user_browser_${name}`)
    assert.deepEqual(required.filter(key => !keys.includes(key)), [], `${name} is missing a field the shell needs`)
    const known: readonly string[] = [...required, ...optional]
    assert.deepEqual(keys.filter(key => !known.includes(key)), [], `${name} sends a field the shell refuses`)
  }
})

test("the bridge sends the annotation overlay exactly as the shell reads it", () => {
  assert.deepEqual(sent("user_browser_eval_script").sort(), [...overlayFields].sort())
})

test("a conversation's tab is created with the owner field the shell accepts", () => {
  const bridge = readFileSync(new URL("../../desktop/src-tauri/src/desktop-host-bridge.js", import.meta.url), "utf8")
  const owned = /\? \{ ([\w, ]+) \}\s*: \{ workspaceId, tabId, url, bounds, visible \}/u.exec(bridge)?.[1]?.split(", ")
  assert.deepEqual(owned, [...tabFields.create_tab.required, ...tabFields.create_tab.optional])
})
