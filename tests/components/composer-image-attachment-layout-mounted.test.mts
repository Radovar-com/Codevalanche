import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("composer image attachments show real square previews, reflow, and preserve preview/remove actions", async (t) => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioPdfPreview": "exports.CodevalancheStudioPdfPreview = () => null;",
      "app/_components/Spinner": `
        const React = require("react");
        exports.Spinner = props => React.createElement("span", { ...props, "aria-hidden": "true" });
      `,
      "components/ui/input": "exports.Input = () => null;",
      "components/ui/dropdown-menu": `
        exports.DropdownMenu = () => null;
        exports.DropdownMenuContent = () => null;
        exports.DropdownMenuItem = () => null;
        exports.DropdownMenuTrigger = () => null;
      `,
      "components/ui/tooltip": "exports.SimpleTooltip = ({ children }) => children;",
    },
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheStudioChatPendingAttachments } from "@/app/studio/_components/CodevalancheStudioChatComposerAttachments";
      import { CodevalancheStudioChatAttachmentPreviewDialog } from "@/app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog";
      import { useCodevalancheChatAttachmentPreviewState } from "@/app/studio/_components/useCodevalancheChatAttachmentPreview";

      const root = createRoot(document.getElementById("root"));
      const calls = [];
      const svg = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='80' viewBox='0 0 160 80'%3E%3Crect width='160' height='80' fill='%23ff0000'/%3E%3C/svg%3E";
      const attachments = [
        { localId: "img-1", fileName: "wide-red.png", mimeType: "image/png", sizeBytes: 12, kind: "image", previewUrl: svg, status: "ready", error: null },
        { localId: "img-2", fileName: "second.png", mimeType: "image/png", sizeBytes: 14, kind: "image", previewUrl: svg, status: "ready", error: null },
        { localId: "img-3", fileName: "third.png", mimeType: "image/png", sizeBytes: 16, kind: "image", previewUrl: svg, status: "ready", error: null },
        { localId: "img-4", fileName: "fourth.png", mimeType: "image/png", sizeBytes: 18, kind: "image", previewUrl: svg, status: "ready", error: null },
      ];
      function App({ removeDisabled }) {
        const preview = useCodevalancheChatAttachmentPreviewState();
        return <>
          <div data-testid="attachment-composer" style={{ width: "min(680px, calc(100vw - 32px))", margin: "0 auto" }}>
            <CodevalancheStudioChatPendingAttachments
              attachments={attachments} attachmentFeedback={null} removeDisabled={removeDisabled}
              onPreviewAttachment={attachment => {
                calls.push(["preview", attachment.localId]);
                preview.openAttachmentPreview(attachment);
              }}
              onRemoveAttachment={localId => calls.push(["remove", localId])}
              onDismissAttachmentFeedback={() => calls.push(["dismiss"])}
            />
          </div>
          {preview.previewAttachment && <CodevalancheStudioChatAttachmentPreviewDialog
            attachment={preview.previewAttachment} zoom={preview.attachmentPreviewZoom}
            zoomPercent={Math.round(preview.attachmentPreviewZoom * 100)}
            onAdjustZoom={preview.adjustAttachmentPreviewZoom} onClose={preview.closeAttachmentPreview}
          />}
        </>;
      }
      function render(removeDisabled = false) {
        root.render(<App removeDisabled={removeDisabled} />);
      }
      render();
      globalThis.__composerImageAttachmentHarness = { render, calls };
      globalThis.__ready = true;
    `,
  }, { viewport: { width: 1280, height: 900 } })

  await page.waitForTimeout(50)
  const thumbnails = page.getByTestId("studio-composer-attachment-thumbnail")
  assert.equal(await thumbnails.count(), 4)
  const first = await thumbnails.first().evaluate((button) => {
    const rect = button.getBoundingClientRect()
    const image = button.querySelector("img")!
    const imageRect = image.getBoundingClientRect()
    return {
      width: rect.width,
      height: rect.height,
      source: image.src,
      objectFit: getComputedStyle(image).objectFit,
      imageWithinTile: imageRect.left >= rect.left && imageRect.right <= rect.right
        && imageRect.top >= rect.top && imageRect.bottom <= rect.bottom,
      accessibleName: button.getAttribute("aria-label"),
    }
  })
  assert.equal(first.width, 72, "the attachment preview uses the compact tile width")
  assert.equal(first.height, 72, "the attachment preview uses the compact tile height")
  assert.equal(first.width, first.height)
  assert.equal(first.objectFit, "cover")
  assert.equal(first.imageWithinTile, true)
  assert.equal(first.accessibleName, "Preview wide-red.png")

  const desktopRows = await thumbnails.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top))
  assert.equal(new Set(desktopRows).size, 1, "four tiles fit on the desktop composer row")

  await page.setViewportSize({ width: 320, height: 900 })
  const narrow = await page.getByTestId("attachment-composer").evaluate((container) => {
    const frame = container.getBoundingClientRect()
    const buttons = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="studio-composer-attachment-thumbnail"]'))
    return {
      frame,
      rows: buttons.map((button) => button.getBoundingClientRect().top),
      withinFrame: buttons.every((button) => {
        const rect = button.getBoundingClientRect()
        return rect.left >= frame.left && rect.right <= frame.right
      }),
    }
  })
  assert.equal(narrow.withinFrame, true, "tiles remain inside the composer at narrow width")
  assert.equal(new Set(narrow.rows.slice(0, 3)).size, 1, "three compact tiles fit on the first row")
  assert.ok(narrow.rows[3]! > narrow.rows[0]!, "the fourth tile wraps instead of overflowing")

  const narrowButton = page.getByTestId("studio-composer-attachment-thumbnail").first()
  await narrowButton.click()
  const dialog = page.getByRole("dialog")
  const preview = dialog.getByRole("img", { name: "wide-red.png", exact: true })
  assert.deepEqual(await preview.evaluate(async (image: HTMLImageElement) => {
    await image.decode()
    return {
      source: image.src,
      objectFit: getComputedStyle(image).objectFit,
      naturalSize: [image.naturalWidth, image.naturalHeight],
    }
  }), { source: first.source, objectFit: "contain", naturalSize: [160, 80] }, "the same attachment opens in full without cropping")
  await dialog.getByRole("button", { name: "Close attachment preview", exact: true }).click()
  await dialog.waitFor({ state: "hidden" })
  await page.getByTestId("studio-composer-attachment-remove").first().click()
  assert.deepEqual(await page.evaluate(() => globalThis.__composerImageAttachmentHarness.calls), [
    ["preview", "img-1"],
    ["remove", "img-1"],
  ], "removing a tile does not also open the preview")

  await page.evaluate(() => globalThis.__composerImageAttachmentHarness.render(true))
  const remove = page.getByTestId("studio-composer-attachment-remove").first()
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>("[data-testid='studio-composer-attachment-remove']")?.disabled === true)
  assert.equal(await remove.isDisabled(), true)
  await remove.evaluate((button: HTMLButtonElement) => button.click())
  assert.equal((await page.evaluate(() => globalThis.__composerImageAttachmentHarness.calls)).length, 2,
    "the existing disabled-removal gate still blocks removal")
  assert.deepEqual(errors, [])
})

declare global {
  var __composerImageAttachmentHarness: {
    render: (removeDisabled?: boolean) => void
    calls: Array<[string, string?]>
  }
  var __ready: boolean | undefined
}

test("live register #4: a file that could not be uploaded says so on its chip, translated, and keeps Remove", async (t) => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/_components/Spinner": `
        const React = require("react");
        exports.Spinner = props => React.createElement("span", { ...props, "aria-hidden": "true" });
      `,
      "components/ui/input": "exports.Input = () => null;",
      "components/ui/dropdown-menu": `
        exports.DropdownMenu = () => null;
        exports.DropdownMenuContent = () => null;
        exports.DropdownMenuItem = () => null;
        exports.DropdownMenuTrigger = () => null;
      `,
      "components/ui/tooltip": "exports.SimpleTooltip = ({ children }) => children;",
    },
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheStudioChatPendingAttachments } from "@/app/studio/_components/CodevalancheStudioChatComposerAttachments";

      const root = createRoot(document.getElementById("root"));
      const calls = [];
      const attachments = [
        { localId: "img-ok", fileName: "ok.png", mimeType: "image/png", sizeBytes: 12, kind: "image", previewUrl: null, status: "ready", error: null },
        { localId: "img-bad", fileName: "image.png", mimeType: "image/png", sizeBytes: 14, kind: "image", previewUrl: null, status: "error", error: "Failed to upload chat attachment." },
        { localId: "doc-bad", fileName: "notes.md", mimeType: "text/markdown", sizeBytes: 16, kind: "document", previewUrl: null, status: "error", error: "Failed to upload chat attachment." },
      ];
      root.render(React.createElement("div", { "data-testid": "attachment-composer", style: { width: "680px" } },
        React.createElement(CodevalancheStudioChatPendingAttachments, {
          attachments,
          attachmentFeedback: null,
          onPreviewAttachment: attachment => calls.push(["preview", attachment.localId]),
          onRemoveAttachment: localId => calls.push(["remove", localId]),
          onDismissAttachmentFeedback: () => calls.push(["dismiss"]),
        })));
      globalThis.__failedChipHarness = { calls };
      globalThis.__ready = true;
    `,
  }, { viewport: { width: 1280, height: 900 } })

  const visible = page.getByTestId("studio-composer-attachment-error")
  await visible.nth(1).waitFor()
  assert.equal(await visible.count(), 2, "both failed chips say so on the chip itself, not only in a tooltip")
  for (const text of await visible.allInnerTexts()) assert.equal(text.trim(), "Upload failed")
  assert.equal(await visible.first().isVisible(), true)
  const failedImage = page.locator('[data-testid="studio-composer-image-attachment"][data-attachment-state="error"]')
  assert.equal(await failedImage.getAttribute("aria-label"), "image.png could not be uploaded")
  assert.match(await failedImage.getAttribute("title") ?? "", /^image\.png could not be uploaded\nFailed to upload chat attachment\.$/u)
  const healthy = page.locator('[data-testid="studio-composer-image-attachment"][data-attachment-state="ready"]')
  assert.equal(await healthy.getByTestId("studio-composer-attachment-error").count(), 0, "a good file shows its name")
  await failedImage.getByTestId("studio-composer-attachment-remove").click()
  await page.getByRole("button", { name: "Remove notes.md" }).click()
  assert.deepEqual(await page.evaluate(() => globalThis.__failedChipHarness.calls), [
    ["remove", "img-bad"],
    ["remove", "doc-bad"],
  ], "a failed chip keeps its Remove action")
  assert.deepEqual(errors, [])
})
