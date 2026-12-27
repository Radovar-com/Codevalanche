import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { readBranchPr } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"

const list = (number: number) => Response.json({ ok: true, pullRequests: [{ number, headSha: "1".repeat(40) }] })

test("a line comment cannot go to the previous branch's pull request while the next one is looked up", async () => {
  const { stripTypeScriptTypes } = await import("node:module")
  const { setImmediate: tick } = await import("node:timers/promises")
  const source = readFileSync(new URL("../../app/studio/_components/useCodevalancheStudioGitLineComment.ts", import.meta.url), "utf8")
  const declaration = source.slice(source.indexOf("export function useCodevalancheStudioGitLineComment") + 7)
  const old = { branch: "work", headSha: "1".repeat(40) }
  for (const [workspaceId, snapshot, same] of [
    ["w", old, true], ["other", old, false], ["w", { ...old, branch: "new" }, false],
  ] as const) {
    let saved: unknown, pending!: (reply: Response) => void, cleanup: (() => void) | undefined
    let previous: unknown[] | undefined
    const ports = {
      readBranchPr,
      useCallback: (fn: unknown) => fn, useState: () => [saved, (v: unknown) => { saved = v }],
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
    pending(list(17))
    await tick()
    assert.equal(render("w", old).activeOpenPr?.number, 17)
    assert.equal(render(workspaceId, snapshot).activeOpenPr?.number ?? null, same ? 17 : null)
    if (!same) {
      pending(list(18))
      await tick()
      assert.equal(render(workspaceId, snapshot).activeOpenPr?.number, 18)
    }
  }
})
