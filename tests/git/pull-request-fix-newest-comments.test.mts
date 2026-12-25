import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheStudioActivityPullRequestFixPrompt } from "../../app/studio/_components/codevalancheStudioActivityGitModel.ts"
import { readCodevalancheStudioPullRequestFixInput } from "../../app/studio/_components/codevalancheStudioGitPullRequestsModel.ts"

test("the agent is handed the newest review comments of a long pull request", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString()
  // As the route gives them: the conversation first, then the comments on lines, each from the oldest.
  const reviewComments = [
    ...Array.from({ length: 30 }, (_, i) => ({ kind: "issue", path: null, line: null, body: `talk-${i}.`, createdAt: at(i * 2) })),
    ...Array.from({ length: 5 }, (_, i) => ({ kind: "review", path: "a.ts", line: i + 1, body: `line-${i}.`, createdAt: at(1 + i * 2) })),
    { kind: "review", path: "a.ts", line: 99, body: "the last remark", createdAt: at(500) },
  ]
  const prompt = buildCodevalancheStudioActivityPullRequestFixPrompt(readCodevalancheStudioPullRequestFixInput({
    number: 42, title: "T", headRefName: "h", baseRefName: "main", mergeability: "mergeable", checks: { rollup: "passing", checks: [] }, reviewComments,
  } as never))
  assert.match(prompt, /the last remark/)
  assert.match(prompt, /talk-29\./)
  assert.doesNotMatch(prompt, /talk-0\./)
  assert.match(prompt, /16 more review comments/)
  assert.ok(prompt.indexOf("talk-28.") < prompt.indexOf("the last remark"), "in the order they were written")
})
