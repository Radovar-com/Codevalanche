import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_STUDIO_EXTERNAL_IMAGE_PROXY_ROUTE } from "../../app/studio/_components/codevalancheStudioAssistantMarkdownImage.ts"

// The proxy itself is native: tests/chat/fn2-image-proxy.rs and fn2-image-oracle.rs.
test("the client and the server agree on where the proxy lives", () => {
  assert.equal(CODEVALANCHE_STUDIO_EXTERNAL_IMAGE_PROXY_ROUTE, "/api/codevalanche-desktop/image-proxy")
})
