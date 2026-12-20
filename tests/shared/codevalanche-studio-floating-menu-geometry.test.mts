import assert from "node:assert/strict"
import test from "node:test"

import {
  followCodevalancheStudioFloatingMenuTrigger,
  resolveCodevalancheStudioFloatingMenuPosition,
} from "../../app/studio/_components/codevalancheStudioFloatingMenuGeometry.ts"

test("floating menu opens below a trigger near the viewport top", () => {
  assert.deepEqual(resolveCodevalancheStudioFloatingMenuPosition({
    trigger: { left: 260, right: 292, top: 10, bottom: 42 },
    menu: { width: 176, height: 80 },
    viewport: { width: 320, height: 200 },
  }), {
    left: 116,
    top: 46,
    placement: "below",
  })
})

test("floating menu opens above a trigger near the viewport bottom", () => {
  assert.deepEqual(resolveCodevalancheStudioFloatingMenuPosition({
    trigger: { left: 260, right: 292, top: 160, bottom: 192 },
    menu: { width: 176, height: 80 },
    viewport: { width: 320, height: 200 },
  }), {
    left: 116,
    top: 76,
    placement: "above",
  })
})

test("floating menu clamps its horizontal position to both viewport edges", () => {
  assert.equal(resolveCodevalancheStudioFloatingMenuPosition({
    trigger: { left: 0, right: 32, top: 100, bottom: 132 },
    menu: { width: 176, height: 80 },
    viewport: { width: 360, height: 240 },
  }).left, 8)
  assert.equal(resolveCodevalancheStudioFloatingMenuPosition({
    trigger: { left: 328, right: 360, top: 100, bottom: 132 },
    menu: { width: 176, height: 80 },
    viewport: { width: 360, height: 240 },
  }).left, 176)
})

test("floating menu clamps its vertical position when neither side fully fits", () => {
  assert.deepEqual(resolveCodevalancheStudioFloatingMenuPosition({
    trigger: { left: 180, right: 212, top: 55, bottom: 87 },
    menu: { width: 176, height: 100 },
    viewport: { width: 240, height: 120 },
  }), {
    left: 36,
    top: 8,
    placement: "above",
  })
})

test("an open menu follows its trigger through a scroll while the trigger stays in sight", () => {
  const viewport = { width: 700, height: 800 }
  const scroller = { left: 0, right: 700, top: 0, bottom: 400 }
  assert.deepEqual(followCodevalancheStudioFloatingMenuTrigger({ trigger: { left: 600, right: 624, top: 300, bottom: 324 }, scroller, viewport }),
    { left: 600, right: 624, top: 300, bottom: 324 })
  // A document scroll (no scroller element) is judged against the window.
  assert.deepEqual(followCodevalancheStudioFloatingMenuTrigger({ trigger: { left: 600, right: 624, top: 700, bottom: 724 }, scroller: null, viewport }),
    { left: 600, right: 624, top: 700, bottom: 724 })
})

test("an open menu closes once a scroll takes its trigger out of sight or away", () => {
  const viewport = { width: 700, height: 800 }
  const scroller = { left: 0, right: 700, top: 0, bottom: 400 }
  assert.equal(followCodevalancheStudioFloatingMenuTrigger({ trigger: { left: 600, right: 624, top: 410, bottom: 434 }, scroller, viewport }), null, "below the scroller")
  assert.equal(followCodevalancheStudioFloatingMenuTrigger({ trigger: { left: 600, right: 624, top: 390, bottom: 414 }, scroller, viewport }), null, "half hidden")
  assert.equal(followCodevalancheStudioFloatingMenuTrigger({ trigger: { left: 600, right: 624, top: -30, bottom: -6 }, scroller: null, viewport }), null, "above the window")
  assert.equal(followCodevalancheStudioFloatingMenuTrigger({ trigger: { left: 0, right: 0, top: 0, bottom: 0 }, scroller, viewport }), null, "unmounted (empty box)")
  assert.equal(followCodevalancheStudioFloatingMenuTrigger({ trigger: null, scroller, viewport }), null, "gone")
})
