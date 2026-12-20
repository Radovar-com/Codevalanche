/**
 * Studio notices stay inside the conversation column.
 *
 * Measured on 0.2.7793, 2026-09-23: with the Browser side panel open, the
 * composer notice "Your earlier messages are paused. Press Retry to send them
 * in order." showed only "Your…". The Browser panel is a web view layered
 * above the page; any part of a notice inside its area is invisible.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  STUDIO_TOAST_BOUNDS_ATTRIBUTE,
  STUDIO_TOAST_GUTTER_PX,
  STUDIO_TOAST_MAX_WIDTH_PX,
  buildStudioToasterStyle,
  pickStudioToastBoundsElement,
  resolveStudioToastPlacement,
} from "../../app/_components/studioToastPlacement.ts"

const read = (relative: string) => fs.readFileSync(path.join(process.cwd(), relative), "utf8")

test("with the Browser panel open, a notice is centred on the conversation column and never reaches past it", () => {
  // A 1600 px window: sidebar 280 px, conversation column 700 px, Browser panel from x = 980.
  const column = { left: 280, width: 700 }
  const placement = resolveStudioToastPlacement({ bounds: column, viewportWidth: 1600 })
  assert.ok(placement)
  assert.equal(placement.centerX, 630)
  const right = placement.centerX + placement.width / 2
  const left = placement.centerX - placement.width / 2
  assert.ok(right <= column.left + column.width - STUDIO_TOAST_GUTTER_PX, `right edge ${right} stays left of the Browser panel`)
  assert.ok(left >= column.left + STUDIO_TOAST_GUTTER_PX, `left edge ${left} stays right of the sidebar`)
  // Before: the viewport-centred toaster put the notice's middle at x = 800 and
  // its right half (up to x = 1015) under the Browser panel.
  assert.ok(placement.centerX + STUDIO_TOAST_MAX_WIDTH_PX / 2 < 1600 / 2 + STUDIO_TOAST_MAX_WIDTH_PX / 2)
})

test("a narrow column narrows the notice to the column less its gutters", () => {
  const placement = resolveStudioToastPlacement({ bounds: { left: 300, width: 320 }, viewportWidth: 1280 })
  assert.deepEqual(placement, { centerX: 460, width: 320 - 2 * STUDIO_TOAST_GUTTER_PX })
})

test("a wide column keeps today's notice width", () => {
  const placement = resolveStudioToastPlacement({ bounds: { left: 0, width: 1400 }, viewportWidth: 1400 })
  assert.equal(placement?.width, STUDIO_TOAST_MAX_WIDTH_PX)
})

test("no column on screen, or a phone-width window, keeps Sonner's own placement", () => {
  assert.equal(resolveStudioToastPlacement({ bounds: null, viewportWidth: 1600 }), null)
  assert.equal(resolveStudioToastPlacement({ bounds: { left: 0, width: 0 }, viewportWidth: 1600 }), null)
  assert.equal(resolveStudioToastPlacement({ bounds: { left: 0, width: 390 }, viewportWidth: 390 }), null)
  assert.deepEqual(buildStudioToasterStyle(null), { "--width": `min(92vw, ${STUDIO_TOAST_MAX_WIDTH_PX}px)` })
  assert.deepEqual(buildStudioToasterStyle({ centerX: 630, width: 430 }), { left: "630px", "--width": "430px" })
})

test("the column holding focus wins when several conversation columns are mounted", () => {
  const focused = { id: "b" }
  const column = (id: string, width: number, holds: unknown = null) => ({
    id,
    contains: (other: unknown) => other === holds,
    getBoundingClientRect: () => ({ left: 0, width }),
  })
  const a = column("a", 500)
  const b = column("b", 500, focused)
  const hidden = column("hidden", 0, focused)
  assert.equal(pickStudioToastBoundsElement([hidden, a, b], focused)?.id, "b")
  assert.equal(pickStudioToastBoundsElement([hidden, a, b], null)?.id, "a")
  assert.equal(pickStudioToastBoundsElement([hidden], focused), null)
})

test("the one toast host positions notices from the conversation column, fills its list and wraps the text", () => {
  const host = read("app/_components/SonnerToastHost.tsx")
  assert.match(host, /style=\{buildStudioToasterStyle\(placement\)/)
  assert.match(host, /document\.querySelectorAll\(`\[\$\{STUDIO_TOAST_BOUNDS_ATTRIBUTE\}\]`\)/)
  assert.match(host, /toast:\s*\n?\s*"pointer-events-none flex w-full /, "the notice is as wide as the placed list, not a fixed 430 px")
  assert.doesNotMatch(host, /title: "[^"]*\btruncate\b/, "the notice's text wraps instead of ending in an ellipsis")
  assert.match(host, /title: "[^"]*whitespace-normal break-words/)
  const chatPanel = read("app/studio/_components/CodevalancheStudioChatPanel.tsx")
  assert.ok(chatPanel.includes(`${STUDIO_TOAST_BOUNDS_ATTRIBUTE}=""`), "the conversation column carries the bounds attribute")
})
