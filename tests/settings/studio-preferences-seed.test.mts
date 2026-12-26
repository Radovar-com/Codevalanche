import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { buildStudioDurableRendererPreferencesSeedScript } from "../../lib/codevalanche/studio/studioDurableRendererPreferencesSeed.ts"

// Render just the layout and its async seed child. No real Next request,
// desktop state, storage or component side effects enter the test.
type Element = { type: (props: object) => Element | Promise<Element | null>, props: Record<string, unknown> }
function load(file: string, modules: Record<string, object>) {
  const source = readFileSync(new URL("../../app/studio/" + file, import.meta.url), "utf8")
  const js = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports: Record<string, (props: object) => Element> = {}
  const jsx = (type: Element["type"], props: Element["props"]) => ({ type, props })
  runInNewContext(js, {
    exports, Request, Headers,
    require: (id: string) => id === "react/jsx-runtime" ? { jsx, jsxs: jsx } : modules[id] ?? {},
  })
  return exports
}

test("the server seeds only the request owner before chrome and only reads the nonce for an actual script", async () => {
  const calls: string[] = []
  let state: "missing" | "error" | "kept" = "missing"
  const layout = load("layout.tsx", {
    "react-dom": { preload() {} },
    "next/headers": { headers: () => new Headers({ "x-test": "fixture" }) },
    "@/lib/codevalanche/workspace/workspaceTenantContext.ts": {
      resolveCodevalancheWorkspaceTenantContext(request: Request) {
        calls.push(request.url, request.headers.get("x-test") ?? "")
        return { tenantId: "tenant", userId: "user" }
      },
    },
    "@/lib/codevalanche/studio/studioUiStateStore.ts": {
      readStudioAppUiState({tenantId, userId}: {tenantId: string, userId: string}) {
        calls.push(tenantId, userId)
        if (state === "error") throw new Error("synthetic read failure")
        return state === "missing" ? null : { rendererPreferences: { theme: "dark", unlisted: "discard" } }
      },
    },
    "@/lib/codevalanche/studio/studioDurableRendererPreferencesSeed.ts": { buildStudioDurableRendererPreferencesSeedScript },
    "@/lib/security/codevalancheCspNonce.ts": { readCodevalancheCspNonce() { calls.push("nonce"); return "fixture-nonce" } },
    "./_components/CodevalancheDurableRendererPreferencesSeed": load("_components/CodevalancheDurableRendererPreferencesSeed.tsx", {}),
  })
  for (const mode of ["missing", "error", "kept"] as const) {
    calls.length = 0
    state = mode
    const children = layout.default!({ children: null }).props.children as Element[]
    const child = await children[0]!.type({})
    const expected = ["http://codevalanche.local/studio", "fixture", "tenant", "user"]
    if (mode !== "kept") {
      assert.equal(child, null)
      assert.deepEqual(calls, expected)
      continue
    }
    assert.deepEqual(calls, [...expected, "nonce"])
    assert.ok(child)
    const tag = await child.type(child.props)
    assert.ok(tag)
    assert.equal(tag.type as unknown, "script")
    assert.equal(tag.props.nonce, "fixture-nonce")
    const html = tag.props.dangerouslySetInnerHTML as { __html: string }
    assert.equal(html.__html, buildStudioDurableRendererPreferencesSeedScript({ theme: "dark" }))
  }
})
