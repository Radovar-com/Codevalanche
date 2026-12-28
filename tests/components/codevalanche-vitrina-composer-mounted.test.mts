import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

function mountComposer(t: Parameters<typeof mountMotionRegression>[0]) {
  return mountMotionRegression(t, {
    // The Studio shell owns preference and localization bootstrap. Keep its
    // locale fixed while trapping I/O from the real preview components.
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": `
        const studio = require("@/lib/localization/codevalancheStudioLocalization");
        const snapshot = { translator: studio.useCodevalancheStudioLocalization().translator, resolution: { direction: "ltr", resolvedLocale: "en" } };
        exports.useCodevalancheLocalization = () => snapshot;
        exports.getCodevalancheLocalizationSnapshot = () => snapshot;
        exports.getCodevalancheLocalizationServerSnapshot = () => snapshot;
        exports.useCodevalancheTextDirection = () => "ltr";
        exports.readCodevalancheTextDirection = () => "ltr";
      `,
    },
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { TooltipProvider } from "@/components/ui/tooltip";
      import { CodevalancheComposerGallery } from "@/app/studio/vitrina/_components/CodevalancheComposerGallery";
      window.previewEffects = [];
      window.fetch = (...args) => {
        window.previewEffects.push(String(args[0]));
        return Promise.reject(new Error("Vitrina must not call an API"));
      };
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => {
        window.previewEffects.push("microphone");
        throw new Error("Vitrina must not open a microphone");
      };
      // Appearance's shared shell cache runs even in an isolated mount.
      const appearanceCache = new Set(["codevalanche-appearance-v1", "codevalanche-appearance-first-paint-v1", "theme"]);
      for (const name of ["setItem", "removeItem"]) {
        const original = Storage.prototype[name];
        Storage.prototype[name] = function (...args) {
          if (!appearanceCache.has(args[0])) window.previewEffects.push("storage:" + args[0]);
          return original.apply(this, args);
        };
      }
      flushSync(() => createRoot(document.getElementById("root")).render(<TooltipProvider><CodevalancheComposerGallery /></TooltipProvider>));
      window.__ready = true;
    `,
  })
}

test("the Vitrina composer uses real controls with local-only draft, attachments, commands, queue and dictation", async (t) => {
  const { page, errors } = await mountComposer(t)
  const preview = page.locator("#composer-components")
  const editor = preview.getByTestId("codevalanche-composer-editor-row").locator("textarea")
  await editor.fill("/re")
  await preview.getByRole("option", { name: /\/review/ }).waitFor()
  await editor.press("Enter")
  assert.equal(await editor.inputValue(), "/review ")

  await preview.getByRole("button", { name: "Open add menu" }).click()
  await page.getByRole("menuitem", { name: "Add folder", exact: true }).click()
  const folderChip = preview.getByTestId("composer-additional-folders")
  await folderChip.getByText("design-library", { exact: true }).waitFor()
  await folderChip.getByRole("button", { name: /remove reference/i }).click()
  assert.equal(await folderChip.count(), 0)

  const remove = preview.getByRole("button", { name: /remove.*design-notes\.txt/i })
  await remove.click()
  assert.equal(await remove.count(), 0)
  const upload = preview.locator('input[type="file"]').first()
  await upload.setInputFiles({ name: "example.txt", mimeType: "text/plain", buffer: Buffer.from("preview") })
  await preview.getByText("example.txt", { exact: true }).waitFor()

  const microphone = preview.getByTestId("composer-voice-record")
  await microphone.click()
  await preview.locator('[data-voice-phase="recording"]').waitFor()
  await microphone.click()
  await preview.locator('[data-voice-phase="idle"]').waitFor()
  assert.match(await editor.inputValue(), /Summarize the changes made in this conversation/)

  const notice = preview.getByTestId("attachment-capability-notice")
  await notice.waitFor()
  await notice.getByRole("button", { name: /dismiss/i }).click()
  assert.equal(await notice.count(), 0)

  await editor.fill("A follow-up queued locally")
  await editor.press("Enter")
  await preview.getByText("A follow-up queued locally", { exact: true }).waitFor()
  assert.equal(await editor.inputValue(), "")
  await preview.getByRole("button", { name: "Reset", exact: true }).click()
  assert.match(await editor.inputValue(), /Review the latest changes/)
  assert.equal(await preview.getByText("A follow-up queued locally", { exact: true }).count(), 0)
  assert.deepEqual(await page.evaluate(() => (window as typeof window & { previewEffects: string[] }).previewEffects), [])
  assert.deepEqual(errors, [])
})

test("the Vitrina run bar binds the Carbon picker, favorites, reasoning and context to its sample conversation", async (t) => {
  const { page, errors } = await mountComposer(t)
  const preview = page.locator("#composer-components")
  const bar = preview.getByTestId("codevalanche-composer-run-context-row")
  const model = bar.getByTestId("playlist-model-picker-trigger")
  const favorites = page.getByTestId("codevalanche-model-picker-tab-favorites")
  const search = page.getByTestId("codevalanche-model-picker-search")
  const context = bar.getByTestId("codevalanche-context-window-meter")
  await model.waitFor({ timeout: 5_000 })
  await context.click()
  assert.equal(await page.getByTestId("codevalanche-context-usage-ratio").innerText(), "32.0k / 128k (25%)")
  assert.equal(await page.getByTestId("codevalanche-native-auto-compaction").getAttribute("data-threshold-source"), "exact")
  await page.keyboard.press("Escape")

  const effort = bar.getByTestId("codevalanche-effort-picker")
  await effort.click()
  const scale = page.getByRole("slider")
  assert.equal(await scale.getAttribute("data-slot"), "range")
  await scale.focus()
  await scale.press("End")
  assert.match(await scale.getAttribute("aria-valuetext") ?? "", /high|ultra|maximum/i)
  const bolt = bar.getByTestId("codevalanche-fast-mode-toggle")
  await bolt.click()
  await page.locator('[data-testid="codevalanche-speed-option"][data-speed="ultrafast"]').click()
  assert.equal(await bolt.getAttribute("data-fast"), "true")
  const persistent = bar.getByTestId("codevalanche-persistent-toggle")
  await persistent.click()
  assert.equal(await persistent.getAttribute("aria-checked"), "true")
  await page.keyboard.press("Escape")

  await model.click()
  assert.equal(await favorites.getAttribute("aria-selected"), "true")
  await page.locator('[data-favorite-slot="vitrina-codex"]').waitFor()
  await search.fill("Sonnet")
  const add = page.getByRole("menuitemcheckbox", { name: /add .*Sonnet.* to favorites/i })
  await add.click()
  await page.getByRole("menuitemcheckbox", { name: /remove .*Sonnet.* from favorites/i }).waitFor()
  await page.getByRole("menuitemradio", { name: /Sonnet/i }).click()
  assert.match(await model.innerText(), /Sonnet/)
  assert.equal(await context.getAttribute("data-occupancy-status"), "unavailable", "the old model's usage never follows the new selection")
  const permission = bar.getByTestId("codevalanche-native-permission-picker")
  await permission.press("Enter")
  await page.getByRole("menuitemradio", { name: /Accept edits/i }).waitFor({ timeout: 5_000 })
  await page.keyboard.press("Escape")
  await preview.getByRole("button", { name: "Reset", exact: true }).click()
  assert.match(await model.getAttribute("aria-label") ?? "", /GPT-6 Sol/)
  await model.click()
  assert.equal(await page.getByRole("menuitemradio", { name: /Sonnet/i }).count(), 0)
  assert.deepEqual(await page.evaluate(() => (window as typeof window & { previewEffects: string[] }).previewEffects), [])
  assert.deepEqual(errors, [])
})

test("the Vitrina composer runs its hands-free controls with local voice state", async (t) => {
  const { page, errors } = await mountComposer(t)
  const preview = page.locator("#composer-components")
  const editor = preview.getByTestId("codevalanche-composer-editor-row").locator("textarea")
  await preview.getByText(/To start hands-free, send the draft and stop the run/).waitFor()
  await editor.press("Enter")
  // A new run-stop deliberately ignores a pointer click just after the Send gesture.
  await preview.getByTestId("playlist-composer-stop").press("Enter")
  await preview.getByTestId("composer-voice-mode-start").click({ timeout: 5_000 })
  await preview.getByTestId("voice-live-stop").waitFor()
  await preview.getByPlaceholder("Listening…", { exact: true }).waitFor()
  await preview.getByRole("button", { name: /turn the microphone off/i }).click()
  assert.equal(await editor.getAttribute("placeholder"), "Microphone off")
  await preview.getByRole("button", { name: /turn the microphone on/i }).click()
  assert.equal(await editor.getAttribute("placeholder"), "Listening…")
  await editor.fill("Keep this text while leaving hands-free")
  await preview.getByTestId("voice-live-stop-voice").click()
  assert.equal(await editor.inputValue(), "Keep this text while leaving hands-free")

  await editor.clear()
  await preview.getByTestId("composer-voice-mode-start").click()
  await preview.getByPlaceholder("Listening…", { exact: true }).waitFor()
  await editor.fill("Send through the voice capsule")
  await preview.getByTestId("voice-live-control").locator('button[type="submit"]').click()
  await preview.getByText("Send through the voice capsule", { exact: true }).waitFor()
  await preview.getByPlaceholder("Thinking…", { exact: true }).waitFor()
  await preview.getByPlaceholder("Agent is speaking…", { exact: true }).waitFor()
  await preview.getByPlaceholder("Listening…", { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => (window as typeof window & { previewEffects: string[] }).previewEffects), [])
  assert.deepEqual(errors, [])
})
