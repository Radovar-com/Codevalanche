import assert from "node:assert/strict"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const THEME = "codevalanche-appearance-v1"

/**
 * The real mirror; only the engine's PATCH answer is replaced, as studio_app_ui_state.rs:184-186 gives it:
 * 200 with the document, or 500 with the message when the file could not be published.
 */
async function mirrorWith(t: test.TestContext, answers: Array<"write-failed" | "refused" | "no-answer">) {
  const events = await import("../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts")
  const mirror = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
  const original = { window: globalThis.window, dispatchEvent: globalThis.dispatchEvent, fetch: globalThis.fetch }
  const target = new EventTarget()
  Object.assign(target, { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } })
  globalThis.window = target as never
  globalThis.dispatchEvent = target.dispatchEvent.bind(target)
  const saved: Record<string, string | null> = {}
  let requests = 0
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    requests += 1
    const answer = answers.shift()
    if (answer === "no-answer") throw new TypeError("Failed to fetch")
    if (answer === "write-failed") return Response.json({ ok: false, error: "Access is denied. (os error 5)" }, { status: 500 })
    if (answer === "refused") return Response.json({ ok: false, error: "invalid_studio_ui_state" }, { status: 400 })
    Object.assign(saved, JSON.parse(String(init?.body)).rendererPreferences)
    return Response.json({ ok: true })
  }) as typeof fetch
  const uninstall = mirror.installStudioDurableRendererPreferencesMirror()
  t.after(() => { uninstall(); Object.assign(globalThis, original) })
  const choose = (value: string) => events.announceCodevalancheDurableRendererPreference(THEME, value)
  return { choose, saved, requests: () => requests, quit: mirror.flushStudioDurableWritesBeforeQuit }
}

for (const failure of ["write-failed", "no-answer"] as const) {
  test(`an appearance choice whose first write met "${failure}" is still there at the next start`, async (t) => {
    const app = await mirrorWith(t, [failure])
    app.choose("dark")
    await app.quit()
    assert.equal(app.saved[THEME], "dark")
    assert.equal(app.requests(), 2)
  })
}

test("a newer choice made while the older one is sent again wins", async (t) => {
  const app = await mirrorWith(t, ["write-failed"])
  app.choose("dark")
  const first = app.quit()
  app.choose("light")
  await Promise.all([first, app.quit()])
  assert.equal(app.saved[THEME], "light")
})

test("a write the engine refuses is not sent again", async (t) => {
  const app = await mirrorWith(t, ["refused"])
  app.choose("dark")
  await app.quit()
  assert.equal(app.requests(), 1)
})
