import assert from "node:assert/strict"
import test from "node:test"
import { describeCodevalancheGitFailure } from "../../lib/codevalanche/workspace/git/gitPlainWords.ts"

test("a timed-out local Commit names the local operation instead of suggesting a remote connection problem", () => {
  const result = describeCodevalancheGitFailure(new Error("git_timeout_after_60000ms"), { localOperation: true })
  assert.equal(result.code, "timed_out")
  assert.doesNotMatch(result.message, /remote|connection/)
  assert.match(result.message, /local|Changes/)
})

test("a transport timeout retains its existing remote guidance", () => {
  const result = describeCodevalancheGitFailure(new Error("git_timeout_after_60000ms"))
  assert.equal(result.code, "timed_out")
  assert.match(result.message, /connection to the remote/)
})
