import "../_helpers/codevalancheTestSandboxIsolate.mts"
import test from "node:test"
import { proveNativeCodexMcpChannel } from "../_helpers/security/nativeCodexMcpChannel.mts"
import { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION } from "../../tools/codex-pack/codevalancheDesktopCodexCliIdentity.ts"

test(`bundled Codex ${CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION}: private MCP start/resume/fork preserve tools and history across parallel processes`, {
  skip: process.platform !== "win32", timeout: 90_000,
}, async t => {
  const result = await proveNativeCodexMcpChannel()
  t.diagnostic(JSON.stringify(result))
})
