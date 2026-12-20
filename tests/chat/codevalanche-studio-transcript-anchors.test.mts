import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  TRANSCRIPT_MESSAGE_ANCHOR_PREFIX,
  buildTranscriptMessageAnchorId,
} from "../../app/studio/_components/transcript/messageAnchors.ts"
import {
  DEFAULT_TRANSCRIPT_SURFACE_ID,
  buildScopedTranscriptAnchorId,
} from "../../app/studio/_components/transcript/markerResolution.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("anchor ids are stable and deterministic for the same message id", () => {
  const id = "msg-1234"
  assert.equal(buildTranscriptMessageAnchorId(id), buildTranscriptMessageAnchorId(id))
  assert.equal(buildTranscriptMessageAnchorId(id), `${TRANSCRIPT_MESSAGE_ANCHOR_PREFIX}msg-1234`)
  assert.equal(buildTranscriptMessageAnchorId("  msg-1234  "), buildTranscriptMessageAnchorId(id))
  assert.equal(buildTranscriptMessageAnchorId("   "), "")
})

test("message ids that sanitize to the same string still get distinct anchors", () => {
  const first = buildTranscriptMessageAnchorId("run/1:step")
  const second = buildTranscriptMessageAnchorId("run:1/step")
  assert.notEqual(first, second, "a deep link must not resolve to the wrong message")
  assert.match(first, /^[A-Za-z0-9_-]+$/, "the anchor must be a usable HTML id")
  assert.match(second, /^[A-Za-z0-9_-]+$/)
})

/**
 * AMENDED 20260807 (lane S): the surface used to emit the UNSCOPED id, which is
 * one DOM id per message no matter how many panes render the thread. The pin is
 * now on the SCOPED form. This is a strengthening, not a removal: the property
 * the old pin protected -- every message carries a stable, deterministic anchor
 * derived from its id, landing clear of the sticky header -- is still asserted
 * below, and the scoped id provably contains the unscoped one as its tail, so
 * `buildTranscriptMessageAnchorId` cannot be bypassed by the surface.
 */
test("the transcript surface carries the stable anchor on every message", () => {
  const source = fs.readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioChatTimeline.tsx"),
    "utf8",
  )
  const view = fs.readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioChatMessageView.tsx"),
    "utf8",
  )
  assert.match(source, /import \{[^}]*\bCodevalancheStudioChatMessageView\b[^}]*\} from "\.\/CodevalancheStudioChatMessageView"/)
  assert.match(source, /<CodevalancheStudioChatMessageView\b[\s\S]{0,300}?anchorId=\{buildScopedTranscriptAnchorId\(surfaceId, input\.id\)\}/,
    "the native timeline passes its scoped message anchor to the actual shared leaf")
  assert.match(view, /<article\b[^>]*\bid=\{input\.anchorId\}/, "the leaf attaches that exact anchor to the message element")
  // One scale (16 Nov 2026): the clearance is three 32 space steps on the text unit,
  // the same 96 px as the old `scroll-mt-24` at the 14 px text size, now following it.
  assert.match(view, /<article\b[^>]*\sscroll-mt-\[calc\(var\(--cv-space-8\)\*3\)\][\s"]/, "an anchored message retains its native sticky-header clearance")

  // The scoped id is still the message anchor, prefixed. Pinned behaviourally so
  // "scoped" can never come to mean "some other id the deep link cannot build".
  const scoped = buildScopedTranscriptAnchorId(DEFAULT_TRANSCRIPT_SURFACE_ID, "msg-1234")
  assert.ok(
    scoped.endsWith(buildTranscriptMessageAnchorId("msg-1234")),
    "scoping must wrap the message anchor, never replace it",
  )
  assert.equal(scoped, buildScopedTranscriptAnchorId(DEFAULT_TRANSCRIPT_SURFACE_ID, "msg-1234"))
  assert.match(scoped, /^[A-Za-z0-9_-]+$/, "the anchor must stay a usable HTML id")
})

test("the surface never falls back to an unscoped id when its host names no surface", () => {
  const source = fs.readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioChatTimeline.tsx"),
    "utf8",
  )
  // A `?? ""` default would silently restore the collision while this file's
  // other assertions all kept passing.
  assert.match(
    source,
    /const surfaceId = \(input\.surfaceId \?\? ""\)\.trim\(\) \|\| DEFAULT_TRANSCRIPT_SURFACE_ID/,
  )
  assert.notEqual(DEFAULT_TRANSCRIPT_SURFACE_ID.trim(), "")
  assert.notEqual(
    buildScopedTranscriptAnchorId(DEFAULT_TRANSCRIPT_SURFACE_ID, "m1"),
    buildTranscriptMessageAnchorId("m1"),
    "the default surface must still produce a scoped id, or nothing changed",
  )
})

test("the anchor module exports only what the transcript actually consumes", () => {
  const source = fs.readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/transcript/messageAnchors.ts"),
    "utf8",
  )
  const exported = [...source.matchAll(/^export (?:const|function) (\w+)/gm)].map((match) => match[1])
  assert.deepEqual(
    exported.sort(),
    ["TRANSCRIPT_MESSAGE_ANCHOR_PREFIX", "buildTranscriptMessageAnchorId"],
    "an export with no caller is speculative surface and must not be reintroduced here",
  )
})

test("the removed transcript modules have not come back without a consumer", () => {
  for (const removed of ["assistantSelections.ts", "crossTaskOrigin.ts"]) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, "app/studio/_components/transcript", removed)),
      false,
      `${removed} was removed for having neither a producer nor a consumer`,
    )
  }
})
