// Audit 2026-11-07 (Voce / Browser / Preview): the Stop button stays enabled
// while Studio waits for a Preview it just started. Pressing it must end that
// wait as a cancellation, not as "Failed to start preview." painted over the
// panel the person has just stopped on purpose.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test, { mock } from "node:test"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"

type Session = {
  workspaceId: string
  status: string
  url: string | null
  port: number | null
  pid: number | null
  logPath: string
  startedAt: string | null
  updatedAt: string
  error: string | null
}

const session = (status: string, error: string | null = null): Session => ({
  workspaceId: "cws_fixture",
  status,
  url: status === "running" ? "http://127.0.0.1:3401" : null,
  port: status === "running" ? 3401 : null,
  pid: null,
  logPath: "",
  startedAt: null,
  updatedAt: "2026-11-07T20:00:00.000Z",
  error,
})

async function waitWith(answer: Session) {
  ;(globalThis as { window?: unknown }).window ??= {
    setTimeout: (callback: () => void, delay: number) => globalThis.setTimeout(callback, delay),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(handle),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const realFetch = globalThis.fetch
  const requests: { route: string; method: string; cache: RequestCache | undefined }[] = []
  globalThis.fetch = (async (route: string, init?: RequestInit) => {
    requests.push({ route, method: init?.method ?? "GET", cache: init?.cache })
    return new Response(JSON.stringify({ ok: true, workspaceId: answer.workspaceId, session: answer }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const { waitForCodevalancheWorkspaceBrowserPreviewReady } = await import(
      "../../app/studio/_components/containers/codevalancheWorkspaceBrowserPreviewClient.ts"
    )
    const waiting = waitForCodevalancheWorkspaceBrowserPreviewReady({
      workspaceId: answer.workspaceId,
      initialSession: { ...session("installing"), workspaceId: answer.workspaceId },
      signal: new AbortController().signal,
      onSession: () => {},
    })
    const settled = waiting.then(
      (value) => ({ value, error: undefined as unknown }),
      (error: unknown) => ({ value: undefined, error }),
    )
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setImmediate(resolve))
      mock.timers.tick(5_000)
    }
    return { ...await settled, requests }
  } finally {
    mock.timers.reset()
    globalThis.fetch = realFetch
  }
}

test("the Preview readiness read uses the generated workspace path once", async () => {
  const workspaceId = "project / #1"
  const answer = { ...session("running"), workspaceId }
  const { value, error, requests } = await waitWith(answer)
  assert.equal(error, undefined)
  assert.deepEqual(value, answer)
  assert.deepEqual(requests, [{
    route: codevalancheRoutePath("/api/codevalanche/workspaces/:param/preview", workspaceId),
    method: "GET",
    cache: "no-store",
  }])
})

test("Stop pressed during the readiness wait ends it as a cancellation, not a start failure", async () => {
  const { value, error } = await waitWith(session("stopped"))
  assert.equal(value, undefined)
  assert.ok(error instanceof Error || error instanceof DOMException)
  assert.equal((error as Error).name, "AbortError", `a deliberate Stop surfaced as: ${String(error)}`)
})

test("a launch that ends with the server's own reason is still a start failure", async () => {
  const reason = "Preview runtime is not applicable because this workspace has no supported Next.js or Vite dev server."
  const { error } = await waitWith(session("stopped", reason))
  assert.notEqual((error as Error).name, "AbortError")
  assert.equal((error as Error).message, reason)
  const failed = await waitWith(session("failed", "Preview process exited before readiness"))
  assert.notEqual((failed.error as Error).name, "AbortError")
})

test("the Studio panel shows no failure banner for a cancelled start", () => {
  const source = readFileSync(
    path.join(process.cwd(), "app/studio/_components/containers/PreviewContainer.tsx"),
    "utf8",
  )
  const handler = source.slice(source.indexOf("async function handlePreviewAction"))
  const catchBlock = handler.slice(handler.indexOf("} catch (previewError) {"), handler.indexOf("} finally {"))
  const abortCheck = catchBlock.search(/isAbortError\(previewError\)|previewError[^\n]*\.name === "AbortError"/)
  assert.ok(abortCheck >= 0, "the catch must recognise a cancelled start")
  assert.ok(
    abortCheck < catchBlock.indexOf("input.setError(message)"),
    "a cancelled start must return before painting the failure banner",
  )
})
