import { chromium, type Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import { existsSync } from "node:fs"

export const chromeOnly = { skip: !existsSync(chromium.executablePath()), timeout: 90_000 }

// The page speaks English. The other languages would make the script 100 MB.
export const english: Plugin = { name: "english", setup(build) {
  build.onLoad({ filter: /texts[\\/][^\\/]+[\\/][^\\/]+\.json$/ }, ({ path }) =>
    /[\\/]en[\\/][^\\/]+$/.test(path) ? undefined : { loader: "json", contents: "{}" })
} }

/** Mounts a fixture made of real Mix components in an offline Chrome page. */
export async function mixPage(fixture: string, run: (page: Page) => Promise<void>, plugins: Plugin[] = []) {
  const { build } = await import("esbuild")
  const bundled = await build({ stdin: { contents: fixture, loader: "tsx", resolveDir: process.cwd() },
    bundle: true, write: false, jsx: "automatic", outfile: "test.js", plugins: [english, ...plugins],
    loader: { ".woff2": "empty" }, define: { "process.env.NODE_ENV": '"production"' } })
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" })
    const url = "https://mix.invalid/"
    await context.route("**/*", route => route.request().url() === url ? route.fulfill({ contentType: "text/html",
      body: '<!doctype html><div id="app"></div><div id="notices"></div>' }) : route.abort())
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    await page.goto(url)
    await page.evaluate("window.process = { env: {} }")
    await page.addScriptTag({ content: bundled.outputFiles.find(f => f.path.endsWith(".js"))!.text })
    await run(page)
  } finally { await browser.close() }
}
