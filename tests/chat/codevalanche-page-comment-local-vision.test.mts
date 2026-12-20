import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { register } from "node:module"
import test from "node:test"

// The module imports through the `@/` alias; plain Node needs the same mapping.
register("../../scripts/codevalanche-tsconfig-alias-resolver.mjs", import.meta.url)
const { pageCommentModelSeesImages } = await import("../../app/studio/_components/usePageCommentImages.ts")

// 14 Dec 2026 (1.1.84): a page comment's picture of the page is sent only to a
// model that reads images. A local model reads them with its vision adapter,
// which the host reports on the model row; the driver alone never grants it.
test("a page comment sends its picture to a local model only when its row says it sees images", () => {
  const modelId = "creator-local:ggml-org.qwen4-35b-a3b-gguf:q4_k_m"
  assert.equal(pageCommentModelSeesImages({ modelId, seesImages: true }), true)
  assert.equal(pageCommentModelSeesImages({ modelId }), false)
  assert.equal(pageCommentModelSeesImages({ modelId: null, seesImages: true }), false)
})
