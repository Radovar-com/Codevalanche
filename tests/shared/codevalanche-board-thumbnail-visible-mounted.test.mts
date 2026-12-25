import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a board's page pictures load where the browser reports only whole pictures as visible", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { FrameImage } from "@/app/studio/_components/CodevalancheStudioPageThumbnail"
      // WebKit answers "not intersecting, 0 by 0" for an element inside an <svg>.
      window.IntersectionObserver = class {
        constructor(report) { this.report = report }
        observe(node) { setTimeout(() => this.report([{ target: node, isIntersecting: !node.ownerSVGElement }])) }
        disconnect() {}
      }
      createRoot(document.getElementById("root")).render(<svg viewBox="0 0 320 112">
        <g><FrameImage workspaceId="ws1" pageId="p1" version={1} width={1280} height={800} w={100} h={62} label="One" /></g>
      </svg>)
      window.__ready = true
    `,
    stubsByModule: { "app/studio/_components/usePageCommentImages": `exports.capturePageBitmap=()=>{
      const canvas=document.createElement("canvas");canvas.width=128;canvas.height=80;canvas.getContext("2d").fillRect(0,0,9,9);return createImageBitmap(canvas)};` },
  }))
  await page.locator("image.cv-board-thumbnail").waitFor({ state: "attached", timeout: 5000 })
  assert.deepEqual(errors, [])
})
