import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheStudioPresentKinds } from "../../app/studio/_components/codevalancheStudioPresentKinds.ts"

test("the bar offers the project's panel only beside its Coordinator, and the phone only when there is one", () => {
  const kinds = (android: boolean, project: boolean) => codevalancheStudioPresentKinds({ android, project })
  assert.deepEqual([kinds(false, false), kinds(true, false), kinds(false, true), kinds(true, true)], [[], ["android"], ["worker"], ["android", "worker"]])
  assert.equal(kinds(true, true), kinds(true, true), "the same list, so the bar is not drawn again")
})
