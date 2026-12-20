import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { chromium, type Page } from "@playwright/test"

import { buildPanelBundle } from "./_helpers/repair-r09/L2/_harness/panelBundle.mts"
import { panelEntrySource } from "./_helpers/repair-r09/L2/_harness/panelEntry.mts"

type ResponseFixture = {
  kind: "pinned" | "local" | "unavailable"
  limitations?: string[]
  hold?: boolean
  /** Native command names of a pinned answer (default: compact and review). */
  names?: string[]
  /** Custom prompt commands of a pinned answer: name to the source id its listing carried. */
  prompts?: Record<string, string>
}
// One scripted answer to the explicit prompt-expansion POST (QSV-03a).
type PostFixture = { status: number; error?: string; text?: string; hold?: boolean }
type OpenOptions = { posts?: PostFixture[]; fixedTime?: string }

// Keep the production panel, catalog client, slash menu and invocation path mounted.
// Only the external HTTP boundary and unrelated panel neighbours are fixtures.
let panelScript: Promise<string> | undefined
async function openPanel(t: TestContext, responses: ResponseFixture[], options: OpenOptions = {}): Promise<Page> {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  panelScript ??= buildPanelBundle({
    entry: panelEntrySource({ initialConversation: "draft" }),
    modules: {
      "./InlineChip": `const React = require("react"); exports.InlineChip = (props) => React.createElement("span", null, props.label, props.children);`,
    },
  })
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => {
    errors.push(error.stack || error.message)
    t.diagnostic(error.stack || error.message)
  })
  await page.route("http://127.0.0.1/catalog-recovery", (route) => route.fulfill({
    contentType: "text/html", body: '<div id="root" class="flex h-screen flex-col"></div>',
  }))
  await page.goto("http://127.0.0.1/catalog-recovery")
  // A controllable receive-time clock: only Date moves, every timer keeps running.
  if (options.fixedTime) await page.clock.setFixedTime(new Date(options.fixedTime))
  await page.addScriptTag({ content: await panelScript })
  await page.waitForSelector("textarea", { timeout: 10_000 })
  await page.evaluate(({ fixtures, posts }) => {
    const previous = globalThis.fetch
    const requests: { connectionId: string; aborted: boolean; settled: boolean; release?: () => void }[] = []
    const postBodies: Record<string, string>[] = []
    ;(globalThis as any).__recoveryRequests = requests
    ;(globalThis as any).__recoveryPosts = postBodies
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url) === "/api/codevalanche-desktop/harness-commands" && init?.method === "POST") {
        // The explicit expansion: record exactly what the client sent, answer from the script.
        const body = JSON.parse(String(init.body)) as Record<string, string>
        const fixture = posts[postBodies.length]
        postBodies.push(body)
        if (!fixture) throw new Error("Unexpected prompt expansion")
        if (fixture.hold) await new Promise<void>(() => {})
        if (fixture.status !== 200) return new Response(JSON.stringify({ error: fixture.error }), { status: fixture.status })
        return new Response(JSON.stringify({
          kind: "prompt", text: fixture.text,
          identity: {
            workspaceRoot: body.workspaceRoot, driverId: body.driverId, harnessId: body.harnessId, connectionId: body.connectionId,
            modelConnectionId: body.modelConnectionId ?? null, nativeAccountRef: body.nativeAccountRef ?? null,
            requestedHarnessVersion: body.harnessVersion ?? null, runtimeVersion: null, runtimeFingerprint: null,
          },
        }))
      }
      if (!String(url).startsWith("/api/codevalanche-desktop/harness-commands") || (init?.method && init.method !== "GET")) {
        return previous(url as never, init)
      }
      const values = Object.fromEntries(new URL(String(url), "http://127.0.0.1").searchParams)
      const fixture = fixtures[requests.length]
      if (!fixture) throw new Error("Unexpected catalog retry")
      const request = { connectionId: values.connectionId, aborted: false, settled: false, release: undefined as (() => void) | undefined }
      requests.push(request)
      init?.signal?.addEventListener("abort", () => { request.aborted = true })
      // An external response may arrive after abort. Preserve that race for A→B→A.
      if (fixture.hold) await new Promise<void>((resolve) => { request.release = resolve })
      request.settled = true
      if (fixture.kind === "unavailable") return new Response("{}", { status: 500 })
      return new Response(JSON.stringify({
        schema: "codevalanche.harness-commands@2", status: "partial",
        harnessId: values.harnessId, connectionId: values.connectionId,
        identity: {
          workspaceRoot: values.workspaceRoot, driverId: values.driverId, harnessId: values.harnessId,
          connectionId: values.connectionId,
          modelConnectionId: values.modelConnectionId ?? null, nativeAccountRef: values.nativeAccountRef ?? null,
          requestedHarnessVersion: values.harnessVersion ?? null, runtimeVersion: null, runtimeFingerprint: null,
        },
        commands: fixture.kind === "pinned" ? [
          ...(fixture.names
            ? fixture.names.map((name) => ({ name, description: `Native ${name}`, delivery: { kind: "native" }, provenance: "codex-pinned" }))
            : [
              { name: "compact", description: "Compact the native session", delivery: { kind: "native" }, provenance: "codex-pinned" },
              { name: "review", description: "Review changes", delivery: { kind: "unsupported", reason: "native-control-adapter-unavailable" }, provenance: "codex-pinned" },
            ]),
          ...Object.entries(fixture.prompts ?? {}).map(([name, sourceId]) => ({
            name, description: `Custom ${name}`, delivery: { kind: "prompt", sourceId }, provenance: "codex-custom-prompt",
          })),
        ] : [
          { name: "model", description: "Choose model", delivery: { kind: "ui", target: "model" }, provenance: "codevalanche-local" },
        ],
        observedAt: "2026-10-08T00:00:00.000Z",
        limitations: fixture.limitations ?? ["native-tui-actions-require-explicit-adapters", "runtime-version-not-independently-observed"],
        provenance: { kind: fixture.kind === "pinned" ? "codex-pinned" : "codevalanche-local", source: fixture.kind === "pinned" ? "controlled-pinned-source" : null },
      }))
    }) as typeof fetch
  }, { fixtures: responses, posts: options.posts ?? [] })
  t.after(() => assert.deepEqual(errors, [], "the mounted panel has no page errors"))
  return page
}

const requests = (page: Page) => page.evaluate(() => (globalThis as any).__recoveryRequests.map(
  ({ connectionId, aborted, settled }: { connectionId: string; aborted: boolean; settled: boolean }) => ({ connectionId, aborted, settled }),
) as { connectionId: string; aborted: boolean; settled: boolean }[])
const unavailableNotice = (page: Page) => page.getByText("studio.composer.nativeCommandsUnavailable", { exact: true })
const compactOption = (page: Page) => page.getByRole("option").filter({ hasText: "/compact" })

for (const limitation of ["native-discovery-busy", "native-command-metadata-unavailable", "codex-runtime-source-unverified"]) {
  // A latched local fallback would leave /compact absent after explicit reopening.
  test(`explicit reopening retries a local partial catalog with ${limitation}`, async (t) => {
    const page = await openPanel(t, [{ kind: "local", limitations: [limitation] }, { kind: "pinned" }])
    const textarea = page.locator("textarea")
    await textarea.fill("/")
    await unavailableNotice(page).waitFor()
    await textarea.fill("/comp")
    await page.waitForTimeout(150)
    assert.equal((await requests(page)).length, 1, "typing in the open menu does not rediscover commands")
    await textarea.fill("")
    await page.getByRole("listbox").waitFor({ state: "hidden" })
    // Local-only server catalog entries expire after one second.
    await page.waitForTimeout(1200)
    await textarea.fill("/")
    await page.waitForTimeout(200)
    assert.equal((await requests(page)).length, 2, "reopening must make a second GET for the same binding")
    await compactOption(page).waitFor()
    assert.equal(await unavailableNotice(page).count(), 0)
  })
}

// Treating every partial catalog as unavailable lies about pinned native commands.
test("pinned partial commands stay dispatchable and cached with a truthful partial notice", async (t) => {
  const page = await openPanel(t, [{ kind: "pinned" }])
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await compactOption(page).waitFor()
  assert.equal(await unavailableNotice(page).count(), 0, "available native commands are not labelled unavailable")
  await page.getByText("studio.composer.nativeCommandsPartial", { exact: true }).waitFor()
  await textarea.fill("")
  await textarea.fill("/")
  await textarea.fill("/comp")
  await page.waitForTimeout(150)
  assert.equal((await requests(page)).length, 1, "a normal pinned partial remains cached across typing and reopening")
  await compactOption(page).click()
  await textarea.press("Enter")
  await page.waitForFunction(() => (globalThis as any).__panel.read().runs.length === 1)
  const state = await page.evaluate(() => (globalThis as any).__panel.read())
  assert.deepEqual(state.runs.map((run: { prompt: string }) => run.prompt), ["/compact "])
})

test("an unavailable catalog keeps accurate copy and retries only after explicit reopening", async (t) => {
  const page = await openPanel(t, [{ kind: "unavailable" }, { kind: "pinned" }])
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await unavailableNotice(page).waitFor()
  assert.equal(await compactOption(page).count(), 0)
  await textarea.fill("/c")
  await textarea.fill("/co")
  await textarea.fill("/comp")
  await page.waitForTimeout(150)
  assert.equal((await requests(page)).length, 1, "a failed request does not retry on each keystroke")
  await textarea.fill("")
  await textarea.fill("/")
  await compactOption(page).waitFor()
  assert.equal((await requests(page)).length, 2)
})

test("a stable local-only partial catalog remains cached and accurately unavailable", async (t) => {
  const page = await openPanel(t, [{ kind: "local", limitations: ["native-command-list-adapter-unavailable"] }])
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await unavailableNotice(page).waitFor()
  await textarea.fill("")
  await textarea.fill("/")
  await page.waitForTimeout(150)
  assert.equal((await requests(page)).length, 1, "unsupported discovery is not treated as a transient failure")
  assert.equal(await compactOption(page).count(), 0)
})

// Claude Code and Codex list the same commands for every model of one account:
// a model switch keeps the catalog it already has and asks for nothing.
test("a model switch on the same account keeps the command catalog without a new discovery", async (t) => {
  const page = await openPanel(t, [{ kind: "pinned" }])
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await compactOption(page).waitFor()
  await page.evaluate(() => (globalThis as any).__panel.selectModel("codex:gpt-c"))
  await textarea.fill("")
  await textarea.fill("/")
  await compactOption(page).waitFor()
  await page.waitForTimeout(150)
  assert.deepEqual((await requests(page)).map((row) => [row.connectionId, row.aborted]), [["account-a", false]])
})

// The old A unavailable callback must not reset the new A request's latch.
test("an aborted A callback cannot clear the current A request after A→B→A", async (t) => {
  const page = await openPanel(t, [
    { kind: "unavailable", hold: true }, { kind: "pinned", hold: true }, { kind: "pinned", hold: true },
  ])
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await page.waitForFunction(() => (globalThis as any).__recoveryRequests.length === 1)
  await page.evaluate(() => (globalThis as any).__panel.selectModel("codex:gpt-b"))
  await page.getByRole("listbox").waitFor({ state: "hidden" })
  await textarea.fill("")
  await textarea.fill("/")
  await page.waitForFunction(() => (globalThis as any).__recoveryRequests.length === 2)
  await page.evaluate(() => (globalThis as any).__panel.selectModel("codex:gpt-a"))
  await page.getByRole("listbox").waitFor({ state: "hidden" })
  await textarea.fill("")
  await textarea.fill("/")
  await page.waitForFunction(() => (globalThis as any).__recoveryRequests.length === 3)
  assert.deepEqual((await requests(page)).map((row) => [row.connectionId, row.aborted]), [["account-a", true], ["account-b", true], ["account-a", false]])
  await page.evaluate(() => (globalThis as any).__recoveryRequests[0].release())
  await page.waitForTimeout(150)
  assert.equal((await requests(page))[2].aborted, false, "late old A completion must leave the latest A request alive")
  await page.getByText("studio.composer.nativeCommandsLoading", { exact: true }).waitFor()
  await page.evaluate(() => (globalThis as any).__recoveryRequests[2].release())
  await compactOption(page).waitFor()
  await page.evaluate(() => (globalThis as any).__recoveryRequests[1].release())
  await page.waitForTimeout(150)
  assert.equal(await unavailableNotice(page).count(), 0)
  assert.equal((await requests(page)).length, 3)
})

// ---- QSV-03a: freshness by local receive time, one shared request, explicit source-changed recovery ----
// A controllable clock (only Date moves). The fixture's observedAt is a week older than every instant below on purpose:
// freshness must come from when the client RECEIVED the answer, or every reopening would look expired.
const T0 = "2026-10-15T12:00:00.000Z"
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000)
const SOURCE_A = "a".repeat(64)
const SOURCE_B = "b".repeat(64)
const option = (page: Page, name: string) => page.getByRole("option").filter({ hasText: `/${name}` })
const appears = (page: Page, name: string) => option(page, name).waitFor({ timeout: 8_000 })
const reopen = async (page: Page) => { await page.locator("textarea").fill(""); await page.locator("textarea").fill("/") }
const waitForRequests = (page: Page, count: number) => page.waitForFunction(
  (expected) => (globalThis as any).__recoveryRequests.length === expected, count, { timeout: 8_000 })
const posted = (page: Page) => page.evaluate(() => (globalThis as any).__recoveryPosts as Record<string, string>[])
const panelState = (page: Page) => page.evaluate(() => (globalThis as any).__panel.read() as {
  prompts: Record<string, string>; runs: { prompt: string }[]; errors: string[]
})

test("a catalog is reused while fresh; after local expiry one explicit reopening asks once and reflects added and removed entries", async (t) => {
  const page = await openPanel(t, [{ kind: "pinned", names: ["compact", "alpha"] }, { kind: "pinned", names: ["compact", "beta"] }], { fixedTime: T0 })
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await appears(page, "alpha")
  for (const seconds of [1, 29]) {
    await page.clock.setFixedTime(at(seconds))
    await reopen(page)
    await appears(page, "alpha")
  }
  await page.waitForTimeout(150)
  assert.equal((await requests(page)).length, 1, "inside the freshness window every reopening reuses the one discovery")
  await page.clock.setFixedTime(at(31))
  await reopen(page)
  await appears(page, "beta")
  assert.equal(await option(page, "alpha").count(), 0, "the entry the new answer no longer lists is retired")
  await page.waitForTimeout(150)
  assert.equal((await requests(page)).length, 2, "one explicit reopening after expiry makes exactly one new GET")
  await textarea.fill("/b")
  await textarea.fill("/be")
  await textarea.fill("/bet")
  await page.clock.setFixedTime(at(31 + 600))
  await page.waitForTimeout(300)
  assert.equal((await requests(page)).length, 2, "no per-letter request and no background polling")
})

test("after expiry the menu and a typed command share one new request, and the command waits for it", async (t) => {
  const page = await openPanel(t, [{ kind: "pinned" }, { kind: "pinned", hold: true }], { fixedTime: T0 })
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await compactOption(page).waitFor()
  await page.clock.setFixedTime(at(31))
  await reopen(page)
  await waitForRequests(page, 2)
  await compactOption(page).click()
  await textarea.press("Enter")
  await page.waitForTimeout(250)
  assert.equal((await requests(page)).length, 2, "the typed command joins the request the reopening made")
  assert.deepEqual((await panelState(page)).runs, [], "it is not sent until the refreshed catalog answers")
  await page.evaluate(() => (globalThis as any).__recoveryRequests[1].release())
  await page.waitForFunction(() => (globalThis as any).__panel.read().runs.length === 1, null, { timeout: 8_000 })
  assert.deepEqual((await panelState(page)).runs.map((run) => run.prompt), ["/compact "])
  assert.equal((await requests(page)).length, 2, "menu and typed command together asked once")
})

test("GET A, POST source changed, GET B keeps the typed command and the next explicit invocation uses B once", async (t) => {
  const page = await openPanel(t, [
    { kind: "pinned", names: ["compact"], prompts: { deploy: SOURCE_A } },
    { kind: "pinned", names: ["compact"], prompts: { deploy: SOURCE_B } },
  ], { fixedTime: T0, posts: [{ status: 409, error: "prompt-source-changed" }, { status: 200, text: "Deploy from B" }] })
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await appears(page, "deploy")
  await textarea.fill("/deploy to staging")
  await textarea.press("Enter")
  await waitForRequests(page, 2)
  await page.waitForFunction(() => (globalThis as any).__recoveryRequests[1].settled, null, { timeout: 8_000 })
  await page.waitForTimeout(250)
  const refused = await panelState(page)
  assert.equal(refused.prompts.draft, "/deploy to staging", "the command and its arguments stay in the draft")
  assert.deepEqual(refused.runs, [], "nothing ran")
  assert.equal((await posted(page)).length, 1, "the recovery GET did not replay the expansion")
  assert.deepEqual(refused.errors, ["studio.composer.commandUnavailable"], "the refusal itself is kept")
  await textarea.press("Enter")
  await page.waitForFunction(() => (globalThis as any).__panel.read().prompts.draft === "Deploy from B", null, { timeout: 8_000 })
  assert.deepEqual((await posted(page)).map((body) => [body.command, body.sourceId, body.arguments]),
    [["deploy", SOURCE_A, "to staging"], ["deploy", SOURCE_B, "to staging"]], "the explicit second invocation expands from B, once")
  assert.deepEqual((await panelState(page)).runs, [], "expansion fills the draft; it never sends")
  assert.equal((await requests(page)).length, 2)
})

test("a recovery refresh overtaken by a binding change publishes nothing and raises no error in the new context", async (t) => {
  const page = await openPanel(t, [
    { kind: "pinned", names: ["compact"], prompts: { deploy: SOURCE_A } },
    { kind: "pinned", names: ["compact"], prompts: { deploy: SOURCE_B }, hold: true },
  ], { posts: [{ status: 409, error: "prompt-source-changed" }] })
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await appears(page, "deploy")
  await textarea.fill("/deploy to staging")
  await textarea.press("Enter")
  await waitForRequests(page, 2)
  const before = await panelState(page)
  await page.evaluate(() => (globalThis as any).__panel.selectModel("codex:gpt-b"))
  await page.evaluate(() => (globalThis as any).__recoveryRequests[1].release())
  await page.waitForTimeout(250)
  assert.equal((await requests(page))[1].aborted, true, "the superseded refresh was aborted with its binding")
  const after = await panelState(page)
  assert.deepEqual(after.errors, before.errors, "the old context's late answer raises nothing in the new one")
  assert.equal(after.prompts.draft, before.prompts.draft, "the draft is untouched")
  assert.equal((await requests(page)).length, 2, "the new binding asks only when it is explicitly opened")
})

test("only a source-changed refusal refreshes the catalog; other refusals never look like staleness", async (t) => {
  const page = await openPanel(t, [{ kind: "pinned", names: ["compact"], prompts: { deploy: SOURCE_A } }],
    { posts: [{ status: 409, error: "prompt-binding-unavailable" }] })
  const textarea = page.locator("textarea")
  await textarea.fill("/")
  await appears(page, "deploy")
  await textarea.fill("/deploy to staging")
  await textarea.press("Enter")
  await page.waitForFunction(() => (globalThis as any).__recoveryPosts.length === 1, null, { timeout: 8_000 })
  await page.waitForTimeout(300)
  assert.equal((await requests(page)).length, 1, "an account or runtime refusal does not re-discover")
  const state = await panelState(page)
  assert.deepEqual(state.errors, ["studio.composer.commandUnavailable"])
  assert.equal(state.prompts.draft, "/deploy to staging")
})
