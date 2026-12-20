import assert from "node:assert/strict"
import test from "node:test"

import {
  captureCodevalancheDesktopRunEnvironmentCredential,
  hasCodevalancheDesktopRunCredentialChanged,
  NO_CODEVALANCHE_DESKTOP_RUN_CREDENTIAL,
} from "../../lib/desktop/codevalancheDesktopRunCredentialScope.ts"

test("an unrelated provider credential update never invalidates the run credential", () => {
  const env: Record<string, string | undefined> = {
    OPENAI_API_KEY: "codex-account-a",
    ANTHROPIC_API_KEY: "claude-account-b",
  }
  const codexCredential = captureCodevalancheDesktopRunEnvironmentCredential(env, "OPENAI_API_KEY")

  env.ANTHROPIC_API_KEY = "claude-account-b-rotated"
  assert.equal(hasCodevalancheDesktopRunCredentialChanged(codexCredential, env), false)

  env.OPENAI_API_KEY = "codex-account-a-rotated"
  assert.equal(hasCodevalancheDesktopRunCredentialChanged(codexCredential, env), true)
})

test("local modes have no external credential and therefore nothing to monitor", () => {
  const env = { OPENAI_API_KEY: "changed-elsewhere" }
  assert.equal(hasCodevalancheDesktopRunCredentialChanged(NO_CODEVALANCHE_DESKTOP_RUN_CREDENTIAL, env), false)
})
