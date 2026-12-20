import assert from "node:assert/strict"
import test from "node:test"
import { isRetryableStudioBootstrapFailure, recoverStudioRead, StudioReadFailure } from "../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts"

// ui-1145, item 1: the studio's first load asks again for anything but a
// sign-in refusal or a missing route, and stops at once for those.
test("the studio load asks again after a conflict or a bad body, never after a sign-in refusal or a missing route", async () => {
  for (const status of [0, 409, 422, 500, 503]) assert.equal(isRetryableStudioBootstrapFailure(new StudioReadFailure(status, "x")), true, String(status))
  for (const status of [401, 403, 404, 405]) assert.equal(isRetryableStudioBootstrapFailure(new StudioReadFailure(status, "x")), false, String(status))
  assert.equal(isRetryableStudioBootstrapFailure(new Error("x")), false)
  let calls = 0
  await assert.rejects(recoverStudioRead(async () => { calls++; throw new StudioReadFailure(401, "signed_out") },
    { shouldRetry: isRetryableStudioBootstrapFailure, delays: [1, 1, 1, 1] }))
  assert.equal(calls, 1, "a sign-in refusal is not asked again")
  calls = 0
  const answer = await recoverStudioRead(async () => { if (++calls < 5) throw new StudioReadFailure(409, "busy"); return "ok" },
    { shouldRetry: isRetryableStudioBootstrapFailure, delays: [1, 1, 1, 1] })
  assert.equal(answer, "ok")
  assert.equal(calls, 5, "four waits give five tries")
})
