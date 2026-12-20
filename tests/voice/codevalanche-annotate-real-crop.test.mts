import assert from "node:assert/strict"
import test from "node:test"

import { resolveCodevalancheAnnotationRealCropBox } from "../../lib/codevalanche/workspace/workspacePreviewAnnotationRealCrop.ts"

/**
 * Annotation wave 1: the chip's picture is cut out of the shell's picture of
 * the tab. The shell may have scaled that picture, so the cut follows the
 * picture's own width; it never leaves the picture.
 */

test("the cut is the element plus a little room, in the picture's own pixels", () => {
  const box = resolveCodevalancheAnnotationRealCropBox({
    rect: { left: 100, top: 50, width: 200, height: 40 },
    viewport: { width: 1000, height: 800 },
    imageWidth: 2000,
    imageHeight: 1600,
  })
  assert.deepEqual(box, { x: 188, y: 88, width: 424, height: 104, scale: 2 })
})

test("a picture the shell scaled down still cuts the same element", () => {
  const box = resolveCodevalancheAnnotationRealCropBox({
    rect: { left: 100, top: 50, width: 200, height: 40 },
    viewport: { width: 2000, height: 1000 },
    imageWidth: 1000,
    imageHeight: 500,
    padding: 0,
  })
  assert.deepEqual(box, { x: 50, y: 25, width: 100, height: 20, scale: 0.5 })
})

test("an element at the edge is cut at the edge, and one off the picture is no picture", () => {
  const edge = resolveCodevalancheAnnotationRealCropBox({
    rect: { left: -20, top: 790, width: 100, height: 40 },
    viewport: { width: 1000, height: 800 },
    imageWidth: 1000,
    imageHeight: 800,
  })
  assert.deepEqual(edge, { x: 0, y: 784, width: 86, height: 16, scale: 1 })
  assert.equal(resolveCodevalancheAnnotationRealCropBox({
    rect: { left: 1200, top: 10, width: 50, height: 50 },
    viewport: { width: 1000, height: 800 },
    imageWidth: 1000,
    imageHeight: 800,
  }), null)
  assert.equal(resolveCodevalancheAnnotationRealCropBox({
    rect: { left: 10, top: 10, width: 50, height: 50 },
    viewport: { width: 0, height: 0 },
    imageWidth: 1000,
    imageHeight: 800,
  }), null)
})
