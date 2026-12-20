/**
 * Explicit negative audit probes. These are expected to FAIL while the
 * documented gaps remain; run with Node's --experimental-strip-types --test.
 * They use only synthetic credentials and never access an account or CLI.
 * Kept outside automatic .test lanes so the existing suite remains a usable
 * regression signal. A green regression suite is NOT a security sign-off.
 */
import assert from "node:assert/strict"
import test from "node:test"

import os from "node:os"
import path from "node:path"
import { resolveCodevalancheSecretProtector } from "../lib/desktop/codevalancheDesktopSecretAtRest.ts"


for (const platform of ["darwin", "linux"] as const) {
  test(`S-03: ${platform} has a non-plaintext default for connector and MCP custody`, () => {
    assert.notEqual(resolveCodevalancheSecretProtector({ CODEVALANCHE_DESKTOP_USER_DATA_DIR: process.cwd() }, platform), null,
      "No platform protector: the stores' null branch serializes secrets as plaintext")
  })
}

// S-04 now lives in codevalanche-security-codex-mcp-channel.test.mts.
