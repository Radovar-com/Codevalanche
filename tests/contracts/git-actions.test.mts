import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { readEditorFile } from "../../lib/generated/contracts/workspace-routes/editor-file-replies.ts"
import { replyJson } from "../../app/studio/_components/replyJson.ts"
import * as actions from "../../lib/codevalanche/workspace/git/readGitActions.ts"
import { readGitActivityResult } from "../../lib/codevalanche/workspace/git/readGitActivity.ts"
import { stripRustComments } from "../../scripts/contracts/wire-constant-readers.mjs"

const file = (name: string) => readFileSync(new URL("../../" + name, import.meta.url), "utf8")
const component = file("app/studio/_components/CodevalancheStudioGitChangesPanel.tsx")
const switching = file("app/studio/_components/useCodevalancheStudioGitBranchSwitch.ts")
function handler(name: string, next: string) {
  const section = component.slice(component.indexOf("const " + name + " = useCallback("), component.indexOf("const " + next + " ="))
  return section.slice(section.indexOf("async ("), section.lastIndexOf("}, [") + 1)
}
const snippets = {
  post: handler("post", "switchBranch"), diff: handler("openDiff", "toggle"), init: handler("initializeRepository", "refreshButton"),
  checkout: switching.slice(switching.indexOf("async (refName)"), switching.lastIndexOf("}, [") + 1),
}
const changes = { repositoryRoot: "/demo", statusToken: "token", headSha: "c".repeat(40), branch: "main",
  staged: [], unstaged: [], untracked: [], diffTotals: null }
const commit = { sha: "c".repeat(40), message: "Save", committedPaths: ["one.txt", " a "] }
const change = (path: string, renamedFrom: string | null = null, indexStatus = renamedFrom ? "R" : "M") =>
  ({ path, renamedFrom, indexStatus, worktreeStatus: " " })
const reviewed = { ...changes, headSha: "a".repeat(40), staged: [change("one.txt"), change(" a ")],
  untracked: [change("sub/file", null, "?")] }
const git = { initialized: true, repositoryRoot: changes.repositoryRoot, headSha: null, currentBranch: "topic", detached: false,
  defaultBranch: "main", upstream: null, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0,
  conflicted: 0, dirty: false, remotes: ["origin"], branches: [] }
const receipt = (state: unknown = git) => ({ ok: true, result: { ok: true, code: "complete", state } })
const hunk = { index: 0, header: "@@ -1 +1 @@", added: 1, deleted: 1 }
const diff = { patch: hunk.header + "\r\n-old\r\n+new\r\n", hunks: [hunk], hunksShown: true, binary: false,
  whitespace: { ignoreWhitespace: false, persistedDefault: true },
  whitespaceControl: { label: "", pressed: false, nextOverrideParam: "1", overrideNotice: null } }

// Git may have made the change: the list is read again and nothing is called refused.
const unconfirmed = ["refresh", "studio.componentCopy.saveUnconfirmed"]

async function run(which: keyof typeof snippets, payload: unknown, options = { status: 200, action: "commit", ref: "refs/heads/topic" },
  review: { snapshot?: typeof reviewed; paths?: string[] } = {}) {
  const events: string[] = []
  const requests: { method: string; body: unknown }[] = []
  const noop = () => {}
  const context = {
    workspaceId: "w", snapshot: review.snapshot ?? reviewed, busy: false, url: () => "/git", onStart: noop, onEnd: noop,
    onSwitched: () => events.push("switched"), onRefused: (reason: string) => events.push(reason),
    request: async (_url: string, init: { method: string; body?: string }) => {
      requests.push({ method: init.method, body: init.body ? JSON.parse(init.body) : null })
      return Response.json(payload, { status: options.status })
    },
  }
  const ports = {
    ...actions, ...context, readGitActivityResult, replyJson, latest: { current: context },
    requestSeq: { current: 0 }, diffRequestSeq: { current: 0 }, activeOwner: { current: true },
    initializePhase: "idle", setInitializePhase: (phase: string) => events.push(phase),
    refresh: async () => events.push("refresh"), studioT: (key: string) => key,
    gitUrl: context.url, codevalancheRoutePath: context.url, scopeCodevalancheAgentCopyUrl: context.url,
    buildCodevalancheStudioGitInitializeRequest: () => ({ surface: "activity_git", action: "init" }),
    setLoading: noop, setBusy: noop, setLastReadAt: noop, setSelection: noop, setActiveRowKey: noop, setHunkDiscardPrompt: noop,
    setError: (error: { message: string } | null) => { if (error) events.push(error.message) },
    setSnapshot: () => events.push("snapshot"), announced: { changed: () => events.push("changed") },
    setDiff: (value: { hunks: unknown[] } | null) => { if (value) events.push("hunks:" + value.hunks.length) },
    commitMessage: "Save", forgetCommitMessage: () => events.push("forget"), joinCodevalancheFailureDetail: noop,
    codevalancheStudioIgnoredFilesNotice: (paths: string[]) => paths?.join(","),
  }
  const action = Function(...Object.keys(ports), "return " + stripTypeScriptTypes(snippets[which]))(...Object.values(ports))
  const result = await (which === "post" ? action({ action: options.action, message: "  Save  ", paths: review.paths })
    : which === "diff" ? action("row", "unstaged", "one.txt") : which === "checkout" ? action(options.ref) : action())
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.method, which === "diff" ? "GET" : "POST")
  return { events, result }
}

test("the native actions return a fresh status, verified paths, numbered hunks and a completed state", () => {
  const rust = (path: string) => stripRustComments(file("desktop/native/rust/codevalanche-projects/src/" + path)).replace(/\s+/gu, "")
  for (const owner of ["git.rs", "git/changes.rs"]) {
    assert.ok(rust(owner).includes("commit_reply(root,sha,message,paths)"))
  }
  assert.ok(rust("git/changes.rs").includes("commit:super::wire::SavedCommit{sha,message,committed_paths:paths},changes:super::status_read::snapshot(root)?,"))
  assert.ok(rust("git.rs").includes('ifcommitted!=reviewed'))
  assert.ok(rust("git.rs").includes('entry["renamedFrom"].as_str()'))
  assert.ok(rust("git/changes.rs").includes('ifstatus["headSha"]==sha'))
  assert.ok(rust("git/changes.rs").includes('hunks::is_what_was_approved(root,&sha,&paths,&pathspec,status,&approved)'))
  assert.ok(rust("git_hunks.rs").includes('entry["indexStatus"]=="R"'))
  assert.ok(rust("git_hunks.rs").includes('!made.is_subset(asked)||!asked.difference(&made).all(back)'))
  assert.ok(rust("git/routes.rs").includes('super::wire::HunkSummary{index:i,header:&h.0,added:h.2,deleted:h.3,}'))
  assert.ok(rust("git/activity.rs").includes('ActivityReply{ok:true,result:super::wire::ActivityResult{ok:true,code:"complete"'))
  assert.ok(rust("git_switching.rs").includes('answer["result"]["files"]=json!(files)'))
})

test("commit receipts keep paths verbatim and regular edits require a fresh status", async () => {
  for (const sha of ["c".repeat(40), "b".repeat(64)]) {
    const reply = await run("post", { ok: true, changes: { ...changes, headSha: sha }, commit: { ...commit, sha } })
    assert.deepEqual(reply.events, ["forget", "snapshot", "changed"])
    assert.deepEqual(reply.result.commit, { ...commit, sha })
  }
  for (const action of ["stage", "unstage", "stage-hunk", "unstage-hunk", "discard", "discard-hunk"]) {
    const options = { action, status: 200, ref: "" }
    assert.deepEqual((await run("post", { ok: true, changes }, options)).events, ["snapshot", "changed"])
    assert.equal((await run("post", { ok: true }, options)).result, null)
  }
})

test("a mismatched or unchanged HEAD cannot retire the draft", async () => {
  for (const [headSha, sha] of [[reviewed.headSha, commit.sha], [null, commit.sha], [reviewed.headSha, reviewed.headSha]]) {
    const reply = await run("post", { ok: true, changes: { ...changes, headSha }, commit: { ...commit, sha } })
    assert.deepEqual(reply.events, unconfirmed)
    assert.equal(reply.result, null)
  }
})

test("staged receipts cover every path of a rename exactly once, in any order", async () => {
  const snapshot = { ...reviewed, staged: [change("New", "new"), change(" a ")] }
  const answer = (committedPaths: string[], paths?: string[]) =>
    run("post", { ok: true, changes, commit: { ...commit, committedPaths } }, undefined, { snapshot, paths })
  for (const wrong of [[], ["New", " a "], ["new", " a "], ["New", "New", " a "],
    ["New", "new", "a"], ["New", "new", " a ", "extra"]]) {
    assert.deepEqual((await answer(wrong)).events, unconfirmed)
  }
  for (const paths of [undefined, []]) {
    assert.deepEqual((await answer(["new", " a ", "New"], paths)).events, ["forget", "snapshot", "changed"])
  }
})

test("ticked files include only selected rename pairs and preserve the original spelling", async () => {
  const snapshot = { ...reviewed, staged: [change("New", "new"), change("extra", "old"), change("copy", "source", "C")] }
  const paths = ["sub\\file", "New", "copy"]
  const answer = (committedPaths: string[]) =>
    run("post", { ok: true, changes, commit: { ...commit, committedPaths } }, undefined, { snapshot, paths })
  const exact = ["New", "sub/file", "new", "copy"]
  for (const wrong of [["New", "sub/file", "copy"], [...exact, "extra"], [...exact, "source"], [...exact, "old"],
    [...exact, "New"], ["New", "sub\\file", "new", "copy"]]) {
    assert.deepEqual((await answer(wrong)).events, unconfirmed)
  }
  assert.deepEqual((await answer(exact)).events, ["forget", "snapshot", "changed"])
})

test("a selected old path restored unchanged can be absent only when it was untracked", async () => {
  const answer = (untracked: ReturnType<typeof change>[], paths?: string[]) => run("post", {
    ok: true, changes, commit: { ...commit, committedPaths: ["new"] },
  }, undefined, { snapshot: { ...reviewed, staged: [change("new", "old")], untracked }, paths })
  const restored = [change("old", null, "?")]
  assert.deepEqual((await answer(restored, ["new", "old"])).events, ["forget", "snapshot", "changed"])
  assert.deepEqual((await answer([], ["new", "old"])).events, unconfirmed)
  assert.deepEqual((await answer(restored)).events, unconfirmed)
  assert.deepEqual((await answer(restored, ["new"])).events, unconfirmed)
})

test("a missing or contradictory receipt cannot clear the draft or replace the current checkout", async () => {
  for (const patch of [{ commit: undefined }, { commit: { ...commit, sha: "bad" } }, { commit: { ...commit, message: "other" } },
    { commit: { ...commit, committedPaths: [null] } }, { error: "bad" }, { changes: { ...changes, repositoryRoot: "/other" } },
    { changes: { ...changes, staged: [null] } }]) {
    const answer = await run("post", { ok: true, changes, commit, ...patch })
    assert.deepEqual(answer.events, unconfirmed)
    assert.equal(answer.result, null)
  }
})

test("failed HTTP responses stay failures and stale status refreshes before displaying the refusal", async () => {
  const options = { status: 409, action: "commit", ref: "refs/heads/topic" }
  assert.deepEqual((await run("post", { ok: false, code: "status_stale" }, options)).events, ["refresh", "studio.projects.errors.changed"])
  assert.deepEqual((await run("post", { ok: true, changes, commit }, options)).events, ["studio.git.requestRefused"])
  assert.deepEqual((await run("init", receipt(), options)).events, ["initializing", "failed"])
  assert.deepEqual((await run("checkout", receipt(), options)).events, ["studio.git.actionFailed"])
})

test("diff reads preserve shown hunks and hide unfiltered parts when requested by the engine", async () => {
  assert.deepEqual((await run("diff", { ok: true, diff })).events, ["hunks:1"])
  for (const row of [{ ...diff, hunksShown: false, patch: "" }, { patch: "", binary: true }, { patch: "text" }]) {
    assert.deepEqual((await run("diff", { ok: true, diff: row })).events, ["hunks:0"])
  }
})

test("a forged ordinal, header, line count or whitespace setting is never offered as a selectable hunk", async () => {
  for (const patch of [{ hunks: [{ ...hunk, index: 2 }] }, { hunks: [{ ...hunk, added: 0 }] },
    { hunks: [{ ...hunk, header: "@@ -2 +2 @@" }] }, { hunks: [null] }, { patch: 3 }, { binary: 1 },
    { hunksShown: "false" }, { whitespaceControl: { ...diff.whitespaceControl, nextOverrideParam: "0" } },
    { whitespace: { ignoreWhitespace: true } }]) {
    assert.deepEqual((await run("diff", { ok: true, diff: { ...diff, ...patch } })).events, ["studio.git.readDiffFailed"])
  }
})

test("init requires a completed result with a confirmed initialized repository", async () => {
  assert.deepEqual((await run("init", receipt())).events, ["initializing", "refresh", "idle"])
  for (const value of [{ ok: true }, { ok: true, result: { ok: false } }, receipt({ ...git, initialized: false, currentBranch: null })]) {
    assert.deepEqual((await run("init", value)).events, ["initializing", "failed"])
  }
})

test("checkout recognizes legacy success, a native local branch and its tracking branch", async () => {
  for (const value of [receipt(), { ok: true, result: { ok: true, code: "complete" } }]) {
    assert.deepEqual((await run("checkout", value)).events, ["switched"])
  }
  const remote = { status: 200, action: "", ref: "refs/remotes/origin/topic" }
  assert.deepEqual((await run("checkout", receipt({ ...git, upstream: "origin/topic" }), remote)).events, ["switched"])
})

test("checkout rejects a false success and keeps the reason and files of refusals", async () => {
  for (const value of [{ ok: true }, { ok: true, result: { ok: true, code: "busy" } }, receipt({ ...git, currentBranch: "other" }),
    receipt({ ...git, repositoryRoot: "/other" }), receipt({ ...git, branches: [{}] })]) {
    assert.deepEqual((await run("checkout", value)).events, ["studio.git.actionFailed"])
  }
  for (const [code, reason] of [["ignored_files_in_the_way", " a "], ["dirty_worktree", "studio.git.switchBranchNeedsCleanTree"]]) {
    const reply = await run("checkout", { ok: false, result: { ok: false, code, files: [" a "] } })
    assert.deepEqual(reply.events, [reason])
  }
})

const fragmentEditor = file("app/studio/_components/CodevalancheStudioDiffFragmentEditor.tsx")
function fragmentPart(first: string, last: string) {
  const start = fragmentEditor.indexOf(first)
  const end = fragmentEditor.indexOf(last, start)
  assert.ok(start >= 0 && end > start)
  return fragmentEditor.slice(start, end)
}
const fragmentPath = "notes/one & two.txt"
const working = { ok: true, path: fragmentPath, content: "new\r\n" }
const exactDiff = { ok: true, diff }

async function readFragment(body: unknown, options: { status?: number; exact?: unknown; exactStatus?: number; cancel?: number } = {}) {
  const requests: string[] = []
  const controller = new AbortController()
  let draft = "unsaved", loaded = "previous", failure: string | null = null
  const ports = {
    readEditorFile, readGitFileDiff: actions.readGitFileDiff, controller, file: { path: fragmentPath },
    workspaceUrl: "/api/codevalanche/workspaces/example", scopeCodevalancheAgentCopyUrl: (url: string) => url,
    fragment: { firstLine: null, lines: ["new"], zeroContext: { afterLine: 0, patch: diff.patch, workingBlob: "example" } },
    // Even when the blob matches, the exact unfiltered patch must still be checked.
    matchesWorkingBlob: async () => "raw", normalizeCodevalancheStudioEditorLineEndings: (value: string) => value,
    requestCodevalancheRoute: async (url: string) => {
      requests.push(url)
      const first = requests.length === 1
      const status = (first ? options.status : options.exactStatus) ?? 200
      return { status, ok: status >= 200 && status < 300, json: async () => {
        if (requests.length === options.cancel) controller.abort()
        return first ? body : "exact" in options ? options.exact : exactDiff
      } }
    },
    setValue: (value: string) => { draft = value },
    setLoaded: (value: { content: string }) => { loaded = value.content },
    setFailure: (value: string | null) => { failure = value },
  }
  const code = fragmentPart("function locateFragment(", "async function matchesWorkingBlob(") +
    fragmentPart("async function load()", "void load()")
  await Function(...Object.keys(ports), stripTypeScriptTypes(code) + "\nreturn load()")(...Object.values(ports))
  assert.equal(new URL(requests[0]!, "https://example.invalid").searchParams.get("path"), fragmentPath)
  if (requests.length === 2) {
    const query = new URL(requests[1]!, "https://example.invalid").searchParams
    assert.deepEqual(Object.fromEntries(query), { view: "diff", group: "unstaged", path: fragmentPath, ignoreWhitespace: "0" })
  }
  return { draft, loaded, failure, calls: requests.length }
}

test("fragment reads preserve the draft when the file is missing, unsupported or belongs elsewhere", async () => {
  for (const [body, status] of [
    [{ ...working, path: "other" }, 200], [{ ...working, path: undefined }, 200], [{ ...working, ok: 1 }, 200],
    [{ ...working, code: "refused" }, 200], [{ ...working, content: "new\r\n\ud800" }, 200], [working, 206],
    [{ ok: false, code: "workspace_file_not_found" }, 404],
    [{ ok: false, code: "workspace_file_unsupported", kind: "binary", sizeBytes: 9 }, 422],
  ] as const) {
    assert.deepEqual(await readFragment(body, { status }), { draft: "unsaved", loaded: "previous", failure: "load", calls: 1 })
  }
  assert.deepEqual(await readFragment({ ...working, agentCopy: "copy" }),
    { draft: "unsaved", loaded: "previous", failure: "changed", calls: 1 })
})

test("fragment reads require the original patch without hidden, binary or contradictory changes", async () => {
  for (const exact of [
    { ...exactDiff, ok: "true" }, { ...exactDiff, error: "refused" }, { ...exactDiff, code: "failed" },
    { ok: true, diff: { ...diff, binary: true } }, { ok: true, diff: { ...diff, hunksShown: false } },
    { ok: true, diff: { patch: diff.patch, whitespace: { ignoreWhitespace: true } } },
    { ok: true, diff: { ...diff, hunks: [{ ...hunk, added: 2 }] } },
    { ok: true, diff: { patch: diff.patch + "\n" } }, { ok: true }, null,
  ]) assert.deepEqual(await readFragment(working, { exact }),
    { draft: "unsaved", loaded: "previous", failure: "changed", calls: 2 })
  assert.equal((await readFragment(working, { exactStatus: 206 })).failure, "changed")
})

test("fragment reads keep CRLF, accept legacy patches and ignore either late reply", async () => {
  for (const exact of [exactDiff, { ok: true, diff: { patch: diff.patch } }]) {
    assert.deepEqual(await readFragment(working, { exact }), { draft: "new", loaded: working.content, failure: null, calls: 2 })
  }
  for (const cancel of [1, 2]) {
    assert.deepEqual(await readFragment(working, { cancel }), { draft: "unsaved", loaded: "previous", failure: null, calls: cancel })
  }
})

test("a failed refresh never enables a stale fragment save but a failed save can be retried", () => {
  const predicate = Function("dirty", "saving", "failure", "return " + fragmentPart("const canSave = ", "\n").split(" = ")[1])
  for (const failure of ["load", "changed"]) assert.equal(predicate(true, false, failure), false)
  for (const failure of [null, "save"]) assert.equal(predicate(true, false, failure), true)
  assert.equal(predicate(true, true, null), false)
  assert.equal(predicate(false, false, null), false)
})
