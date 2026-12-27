import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import * as git from "../../lib/generated/contracts/workspace-routes/git-reads.ts"

const first = { number: 17, headRefName: "work", state: "open", headSha: "1".repeat(40) }
const detail = { ...first, title: "Work", url: "https://example.test/17", mergeability: "mergeable", draft: false, baseRefName: "main" }
const list = (items: unknown[], extra = {}) => Response.json({ ok: true, pullRequests: items, ...extra })
const item = (extra = {}) => Response.json({ ok: true, pullRequest: { ...detail, ...extra } })

test("single branch lookup distinguishes no result from a malformed or unrelated match", async () => {
  const read = (response: Response) => git.readBranchPr(response, "work")
  assert.equal((await read(list([])))?.match, null)
  assert.equal((await read(list([first])))?.match?.headSha, first.headSha)
  assert.equal((await read(list([{ number: 17 }])))?.match?.number, 17)
  for (const response of [list([{}]), list([first, first]), list([first], { count: 0 }),
    list([], { code: "busy" }), list([first], { ok: false }), list([{ ...first, state: "closed" }]),
    list([{ ...first, headRefOid: "2".repeat(40) }]), list([{ ...first, headRefName: "elsewhere" }]),
    Response.json({ ok: true, pullRequests: [] }, { status: 503 })]) {
    assert.equal(await read(response), null)
  }
})

test("conversation detail must belong to the requested branch and review number", async () => {
  const read = (response: Response) => git.readBranchPrDetail(response, "work", 17)
  assert.equal((await read(item()))?.number, 17)
  for (const body of [{ headRefName: "other" }, { number: 18 }, { headSha: "short" }, { draft: undefined },
    { checks: { rollup: "passing", checks: [] } }, { reviewDecision: "future" }]) {
    assert.equal(await read(item(body)), null)
  }
  assert.equal(await read(Response.json({ ok: true, pullRequest: detail }, { status: 503 })), null)
  const partial = await read(item({ reviewComments: [null, { path: null, line: null, body: "readable" }] }))
  assert.equal(partial?.reviewComments[0]?.body, "readable")
  assert.equal(partial?.reviewCommentsIncomplete, true)
})

test("both branch readers and the secondary activity view consume checked replies", () => {
  const source = (name: string) => readFileSync(new URL("../../app/studio/_components/" + name, import.meta.url), "utf8")
  const bar = source("CodevalancheStudioConversationPullRequestBar.tsx")
  assert.ok(bar.includes("readBranchPr(") && bar.includes("readBranchPrDetail("))
  assert.ok(!bar.includes("as {\n      ok?: boolean\n      pullRequests?:"))
  assert.ok(source("useCodevalancheStudioGitLineComment.ts").includes("readBranchPr("))
  assert.ok(source("useCodevalancheStudioActivityGit.ts").includes("readActivityPullRequest("))
})

test("line comments cannot reuse the previous branch or commit while the next lookup is pending", async () => {
  const { stripTypeScriptTypes } = await import("node:module")
  const { setImmediate: tick } = await import("node:timers/promises")
  const source = readFileSync(new URL("../../app/studio/_components/useCodevalancheStudioGitLineComment.ts", import.meta.url), "utf8")
  const declaration = source.slice(source.indexOf("export function useCodevalancheStudioGitLineComment") + 7)
  const old = { branch: "work", headSha: "1".repeat(40) }
  for (const [workspaceId, snapshot, same] of [
    ["w", old, true], ["other", old, false], ["w", { ...old, branch: "new" }, false],
    ["w", { ...old, headSha: "2".repeat(40) }, false],
  ] as const) {
    let saved: unknown, pending!: (reply: Response) => void, cleanup: (() => void) | undefined
    let previous: unknown[] | undefined
    const ports = {
      ...git, useCallback: (fn: unknown) => fn, useState: () => [saved, (v: unknown) => { saved = v }],
      useEffect: (fn: () => (() => void), deps: unknown[]) => {
        if (!previous || deps.some((d, i) => previous?.[i] !== d)) {
          cleanup?.()
          previous = deps
          cleanup = fn()
        }
      },
    }
    const hook = Function(...Object.keys(ports), stripTypeScriptTypes(declaration) +
      ";return useCodevalancheStudioGitLineComment")(...Object.values(ports))
    const request = () => new Promise<Response>(resolve => { pending = resolve })
    const openPullRequestUrl = () => "fixture"
    const render = (workspaceId: string, snapshot: typeof old) => hook({ workspaceId, request, openPullRequestUrl, snapshot })
    render("w", old)
    pending(list([{ number: 17 }]))
    await tick()
    assert.equal(render("w", old).activeOpenPr?.number, 17)
    assert.equal(render(workspaceId, snapshot).activeOpenPr?.number ?? null, same ? 17 : null)
    if (!same) {
      pending(list([{ number: 18 }]))
      await tick()
      assert.equal(render(workspaceId, snapshot).activeOpenPr?.number, 18)
    }
  }
})
