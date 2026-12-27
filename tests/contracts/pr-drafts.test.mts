import assert from "node:assert/strict"
import { reviewWire } from "../../lib/generated/contracts/workspace-routes/review-replies.ts"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { gitOutput, renderPrDrafts } from "../../scripts/contracts/generate-git-reads.mjs"
import { readPrTemplateReply, readPrSuggestionReply } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const panel = read("app/studio/_components/CodevalancheStudioGitPullRequestsPanel.tsx")
const bar = read("app/studio/_components/CodevalancheStudioConversationPullRequestBar.tsx")
const json = (body: unknown, status = 200) => Response.json(body, { status })
const template = { kind: "single", relativePath: ".github/PULL_REQUEST_TEMPLATE.md", directory: ".github", name: null }
const draft = { ok: true, template, body: "## Plan\r\n", canGenerate: true }
const suggestion = { title: "Work", body: "## Plan\n\nReady", template, instructionsApplied: false }
const suggested = { ok: true, suggestion }
const invalid = [{ ok: "false" }, { ok: 1 }, { ok: false }, { code: "refused" }, { error: "failed" },
  { reason: "action-failed" }, { errorInfo: {} }, { errorCode: "operation_failed" }]

function consume(source: string, scope: string, start: string, end: string, ports: Record<string, unknown>) {
  const offset = source.indexOf(scope)
  const from = source.indexOf(start, offset), to = source.indexOf(end, from)
  assert.ok(offset >= 0 && from > offset && to > from)
  const script = stripTypeScriptTypes("async function consume(){\n" + source.slice(from, to) + "\n}")
  return Function(...Object.keys(ports), script + "\nreturn consume()")(...Object.values(ports))
}

test("PR panel never enables a model from a truthy flag and preserves historical template responses", async () => {
  const run = async (response: Response, aborted = false) => {
    const drafts: { canGenerate: boolean }[] = [], bodies: string[] = [], errors: string[] = []
    await consume(panel, '"/pull-requests?view=template"', "const draft =", "\n      } catch {", {
      response, signal: { aborted }, readPrTemplateReply, setTemplate: drafts.push.bind(drafts),
      setCreateBody: bodies.push.bind(bodies), setCreateError: errors.push.bind(errors),
      describeCodevalancheStudioPrError: () => "refused",
    })
    return { flags: drafts.map(row => row.canGenerate), bodies, errors }
  }
  for (const canGenerate of ["false", 1, null, {}]) {
    assert.deepEqual(await run(json({ ...draft, canGenerate })), { flags: [], bodies: [], errors: ["refused"] })
  }
  for (const value of [draft, { ...draft, template: { relativePath: template.relativePath } },
    { ok: true, body: "## Template", canGenerate: false }, { ...draft, template: null, body: "", canGenerate: false }]) {
    assert.deepEqual(await run(json(value)), { flags: [value.canGenerate], bodies: [value.body], errors: [] })
  }
  assert.deepEqual(await run(json({ ok: true, body: "Older" })), { flags: [false], bodies: ["Older"], errors: [] })
  assert.deepEqual(await run(json(draft), true), { flags: [], bodies: [], errors: [] })
  assert.deepEqual(await run(json(draft, 503)), { flags: [], bodies: [], errors: ["refused"] })
})

test("conversation bar refuses a damaged template instead of treating it as missing", async () => {
  const run = async (res: Response | null, stale = false) =>
    consume(bar, "readPrTemplate: async () => {", "const data =", "\n        },", {
      res, readPrTemplateReply, assertOwner: () => { if (stale) throw Error("stale") },
      CodevalancheStudioError: Error, CODEVALANCHE_STUDIO_ERROR_CODE: { prCreateFailed: "refused" }, studioT: () => "",
    })
  for (const value of [draft, { ...draft, body: "" }, { ...draft, template: { relativePath: "docs/PULL_REQUEST_TEMPLATE.TXT" } }]) {
    assert.equal(await run(json(value)), value.body)
  }
  assert.equal(await run(json({ ...draft, body: "", template: null })), null)
  for (const change of [...invalid, { canGenerate: "false" }, { template: true }, { template: null },
    { template: { ...template, directory: "root" } }, { template: { relativePath: "../PULL_REQUEST_TEMPLATE.md" } }]) {
    await assert.rejects(run(json({ ...draft, ...change })), /refused/u)
  }
  await assert.rejects(run(null), /refused/u)
  await assert.rejects(run(json(draft, 503)), /refused/u)
  await assert.rejects(run(json(draft), true), /stale/u)
})

test("PR suggestion can replace text only after a confirmed response for the current edit", async () => {
  const run = async (response: Response, current = 1, aborted = false) => {
    const bodies: string[] = [], errors: string[] = [], reset: unknown[] = []
    await consume(panel, "const generateDescription = async () =>", "const data =", "\n    } catch {", {
      response, edited: { current }, signal: { aborted }, revision: 1, readPrSuggestionReply,
      keepTyped: (apply: (value: object) => { body: string }) => bodies.push(apply({}).body),
      studioT: (key: string) => key, setTemplate: reset.push.bind(reset), setCreateError: errors.push.bind(errors),
      describeCodevalancheStudioPrError: (operation: string, answer: { code?: string }) => operation !== "generate" ? operation
        : answer.code === "pull_request_template_unreadable" ? "studio.git.prTemplate.unreadable" : "studio.git.prTemplate.generationFailed",
    })
    return { bodies, errors, reset }
  }
  const untouched = { bodies: [], errors: [], reset: [] }
  const failed = { ...untouched, errors: ["studio.git.prTemplate.generationFailed"] }
  for (const change of invalid) assert.deepEqual(await run(json({ ...suggested, ...change })), failed)
  for (const change of [{ title: "" }, { title: 9 }, { body: 1 }, { body: "" }, { body: " " }, { body: "a\0b" }]) {
    assert.deepEqual(await run(json({ ...suggested, suggestion: { ...suggestion, ...change } })), failed)
  }
  for (const value of [suggested, { ok: true, suggestion: { title: "Work", body: suggestion.body } }]) {
    assert.deepEqual(await run(json(value)), { ...untouched, bodies: [suggestion.body] })
  }
  assert.deepEqual(await run(json(suggested, 502)), failed)
  assert.deepEqual(await run(json(suggested), 2), untouched)
  assert.deepEqual(await run(json(suggested), 1, true), untouched)
  assert.deepEqual(await run(json({ ok: false, code: "pull_request_template_unreadable" }, 409)),
    { ...untouched, errors: ["studio.git.prTemplate.unreadable"], reset: [null] })
})

test("template and suggestion follow the native UTF-16 limits and relative path vocabulary", async () => {
  const body = "😀".repeat(10000), title = "😀".repeat(128)
  const preview = (value: unknown) => readPrTemplateReply(json(value))
  const suggest = (change: object) => readPrSuggestionReply(json({ ...suggested, suggestion: { ...suggestion, ...change } }))
  assert.equal((await preview({ ...draft, body })).ok, true)
  assert.equal((await suggest({ body, title })).ok, true)
  for (const text of [body + "x", "x\0", "\ud800"]) {
    assert.equal((await preview({ ...draft, body: text })).ok, false)
    assert.equal((await suggest({ body: text })).ok, false)
  }
  assert.equal((await suggest({ title: title + "x" })).ok, false)
  assert.equal((await readPrSuggestionReply(new Response("{"))).ok, false)
  assert.equal((await readPrTemplateReply(new Response("{"))).ok, false)
  for (const relativePath of ["PULL_REQUEST_TEMPLATE", "docs/pull_request_TEMPLATE.markdown", ".github/Pull_Request_Template.md"]) {
    assert.equal((await preview({ ...draft, template: { relativePath } })).ok, true)
  }
  for (const relativePath of ["/pull_request_template.md", "docs/a/b.md", "pull_request_template.json", "other.md"]) {
    assert.equal((await suggest({ template: { relativePath } })).ok, false)
  }
})

test("native changes to PR drafts invalidate the projection or change the output", t => {
  const output = renderPrDrafts(read)
  assert.ok(read(gitOutput).endsWith("\n" + output))
  const nativeDraft = { ...suggestion, modelId: "m", instructionsSource: "app" }
  assert.ok(reviewWire.Suggestion.safeParse({ ok: true, suggestion: nativeDraft }).success)
  assert.ok(reviewWire.Template.safeParse(draft).success)
  const missing = [
    reviewWire.Template.safeParse({ ...draft, canGenerate: undefined }),
    reviewWire.Template.safeParse({ ...draft, body: undefined, title: draft.body }),
    reviewWire.Suggestion.safeParse({ ok: true, suggestion: { ...nativeDraft, body: undefined, other: "body" } }),
  ]
  for (const mutation of missing) assert.equal(mutation.success, false)
  const cases: [string, string, string, boolean?][] = [
    ["lifecycle", "take(boundary::PR_BODY_UTF16)", "take(1)"],
    ["lifecycle", "take(boundary::PR_TITLE_UTF16)", "take(1)"],
    ["pull_request_template", '("docs", "docs")', '("docs", "other")', true],
    ["pull_request_template", '".markdown"', '".other"', true],
    ["pull_request_template", '"kind":"single"', '"kind":"many"'],
    ["pull_request_template", "content.encode_utf16().count()", "content.chars().count()"],
    ["boundary", "PR_BODY_UTF16: usize = 20000", "PR_BODY_UTF16: usize = 19000", true],
    ["boundary", "PR_TITLE_UTF16: usize = 256", "PR_TITLE_UTF16: usize = 255", true],
  ]
  for (const [file, before, after, generated] of cases) {
    const path = "desktop/native/rust/codevalanche-workspace-github/src/" + file + ".rs"
    assert.ok(read(path).includes(before), before)
    const changed = () => renderPrDrafts((f: string) => f === path ? read(f).replace(before, after) : read(f))
    if (generated) assert.notEqual(changed(), output, before)
    else assert.throws(changed, /Git read contract:/u, before)
  }
  t.diagnostic("PR draft mutations: " + (cases.length + missing.length))
})
