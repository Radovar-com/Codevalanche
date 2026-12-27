import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"

test("retained image group automatically loads a Markdown image through the proxy without a click", async t => {
  const bundle = await build({
    stdin: {
      contents: `import React from "react"; import { createRoot } from "react-dom/client";
        import { CodevalancheStudioAssistantMarkdownImage } from "./app/studio/_components/CodevalancheStudioAssistantMarkdownMedia";
        createRoot(document.getElementById("root")).render(<CodevalancheStudioAssistantMarkdownImage src="https://images.example.org/answer.png" alt="Answer image" workspaceId={null} />);`,
      resolveDir: path.resolve(import.meta.dirname, "../.."), loader: "tsx",
    },
    bundle: true, charset: "utf8", write: false, platform: "browser", format: "iife", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "unrelated-presentation", setup(builder) {
      // The actual image component and its URL policy execute unchanged. Only
      // the translator and closed lightbox, unrelated to image loading, stop at
      // this fixture boundary.
      builder.onResolve({ filter: /^@\/lib\/localization\/codevalancheStudioLocalization$/ }, () => ({ path: "translator", namespace: "fixture" }))
      builder.onResolve({ filter: /^@\/components\/ui\/dialog$/ }, () => ({ path: "dialog", namespace: "fixture" }))
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: args.path === "translator"
        ? 'export const translateCodevalancheStudio = key => key;'
        : 'export const Dialog = () => null; export const DialogContent = () => null; export const DialogTitle = () => null;' }))
    } }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const requested: string[] = []
  const errors: string[] = []
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/*", async route => {
    const url = new URL(route.request().url())
    if (url.origin === "http://image-component.test" && url.pathname === "/") {
      return route.fulfill({ contentType: "text/html", body: '<!doctype html><main id="root"></main>' })
    }
    requested.push(route.request().url())
    if (url.origin === "http://image-component.test" && url.pathname === "/api/codevalanche-desktop/image-proxy") {
      assert.equal(url.searchParams.get("url"), "https://images.example.org/answer.png")
      return route.fulfill({ contentType: "image/png", body: png })
    }
    return route.abort("blockedbyclient")
  })
  await page.goto("http://image-component.test/")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  await page.locator('[data-testid="studio-assistant-markdown-image"][data-state="loaded"]').waitFor()
  assert.equal(await page.getByAltText("Answer image").evaluate((img: HTMLImageElement) => img.naturalWidth), 1)
  assert.deepEqual(requested, ["http://image-component.test/api/codevalanche-desktop/image-proxy?url=https%3A%2F%2Fimages.example.org%2Fanswer.png"])
  assert.deepEqual(errors, [])
})
