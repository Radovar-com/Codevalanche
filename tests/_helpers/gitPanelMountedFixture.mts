import type { TestContext } from "node:test"
import { chromium, type Browser, type Page } from "@playwright/test"
import { build } from "esbuild"
import path from "node:path"

/**
 * Real Studio Git surfaces in Chromium: every module is the product's own, and
 * only the engine (window.fetch), the router and the code editor widget are
 * replaced. A test answers each request the way the engine's route does.
 */
export type GitPanelRequest = {
  readonly method: string
  readonly path: string
  readonly query: Record<string, string>
  readonly body: Record<string, unknown> | null
}
/** `"unreachable"` is a request the engine never answered. */
export type GitPanelAnswer = { readonly status?: number; readonly body: unknown } | "unreachable"

const root = path.join(import.meta.dirname, "../..")

export async function bundleGitPanel(entry: string): Promise<string> {
  const output = await build({
    stdin: { contents: entry, resolveDir: root, loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' }, jsx: "automatic", write: false, logLevel: "error", loader: { ".css": "empty", ".module.css": "empty" },
    plugins: [{ name: "browser-boundary", setup(builder) {
      builder.onResolve({ filter: /^next\/navigation$/ }, args => ({ path: args.path, namespace: "router" }))
      builder.onLoad({ filter: /.*/, namespace: "router" }, () => ({
        contents: "const router={push(href){(globalThis.went??=[]).push(href)},replace(){},refresh(){}};export const useRouter=()=>router;export const useSearchParams=()=>new URLSearchParams();export const usePathname=()=>'/studio'",
      }))
      builder.onResolve({ filter: /^next\/dynamic$/ }, args => ({ path: args.path, namespace: "dynamic" }))
      builder.onLoad({ filter: /.*/, namespace: "dynamic" }, () => ({
        contents: `import React from "react";export default (load,options)=>{const C=React.lazy(()=>Promise.resolve(load()).then(m=>({default:m.default??m})));return props=><React.Suspense fallback={options?.loading?.()??null}><C {...props}/></React.Suspense>}`,
        loader: "jsx", resolveDir: root,
      }))
      builder.onResolve({ filter: /\/CodevalancheStudioCodeEditor$/ }, args => ({ path: args.path, namespace: "editor" }))
      builder.onLoad({ filter: /.*/, namespace: "editor" }, () => ({
        contents: 'export default ({value,onChange}) => <textarea data-testid="code" value={value} onChange={e=>onChange(e.target.value)}/>',
        resolveDir: root, loader: "jsx",
      }))
    } }],
  })
  return output.outputFiles[0]!.text
}

export async function launchGitPanelBrowser(t: TestContext): Promise<Browser> {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  return browser
}

export async function mountGitPanel(
  browser: Browser,
  script: string,
  respond: (request: GitPanelRequest) => GitPanelAnswer | Promise<GitPanelAnswer>,
): Promise<{ page: Page; calls: GitPanelRequest[]; errors: string[] }> {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const calls: GitPanelRequest[] = []
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/test"
    ? route.fulfill({ contentType: "text/html", body: '<style>.hidden{display:none}</style><div id="root"></div>' }) : route.abort())
  await page.exposeFunction("respond", async (request: GitPanelRequest) => {
    calls.push(request)
    return respond(request)
  })
  await page.goto("http://127.0.0.1/test")
  await page.clock.install()
  await page.evaluate(() => {
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href)
      const answered = (globalThis as any).respond({
        method: init?.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      })
      const signal = init?.signal
      const stopped = new Promise<never>((_resolve, reject) => {
        const stop = () => reject(signal!.reason ?? new DOMException("Aborted", "AbortError"))
        if (signal?.aborted) stop()
        signal?.addEventListener("abort", stop, { once: true })
      })
      const answer = await Promise.race([answered, stopped])
      if (answer === "unreachable") throw new TypeError("Failed to fetch")
      return Response.json(answer.body, { status: answer.status ?? 200 })
    }
  })
  await page.addScriptTag({ content: script })
  return { page, calls, errors }
}

export function gate(): { readonly opened: Promise<void>; open(): void } {
  let open!: () => void
  const opened = new Promise<void>(resolve => { open = resolve })
  return { opened, open }
}
