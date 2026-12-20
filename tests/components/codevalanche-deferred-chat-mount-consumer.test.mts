import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

function read(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8")
}

test("the Studio transcript consumes the bounded mount policy behind an interaction-safe boundary", () => {
  const consumer = read("app/studio/_components/CodevalancheStudioDeferredChatTranscriptMount.tsx")
  const panel = readCodevalancheStudioChatPanelSource()

  assert.match(consumer, /resolveCodevalancheDeferredChatMountDecision\(/)
  assert.match(consumer, /applyCodevalancheDeferredChatMountInteraction\(/)
  assert.match(consumer, /shouldMountCodevalancheDeferredChatTranscriptImmediately\(/,
    "a live run that starts after an idle deferral must render without waiting for its old timer")
  assert.match(consumer, /setTimeout\(/)
  assert.match(consumer, /clearTimeout\(/)
  assert.match(consumer, /onPointerDownCapture/)
  assert.match(consumer, /onFocusCapture/)
  assert.match(consumer, /onKeyDownCapture/)
  assert.match(consumer, /children\(\)/,
    "the heavy transcript branch must not be evaluated before the deferred mount resolves")
  assert.match(panel, /CodevalancheStudioDeferredChatTranscriptMount/)
  assert.match(panel, /conversationKey=\{input\.conversationId\}/)
  assert.match(panel, /children=\{\(\) => \(/,
    "the Studio must provide a lazy transcript branch, not a prebuilt React tree")
})
