// 1.1.70 Astra #3/#8: a token selected in a restored terminal never reaches chat.
import assert from "node:assert/strict"
import { test } from "node:test"
import { redactCodevalancheDesktopTerminalText } from "../../lib/desktop/codevalancheDesktopTerminalRedaction.ts"

test("n10_r9_03 GitHub fine-grained, app, xAI and Slack tokens and Basic auth are redacted", () => {
  const pat = "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ"
  for (const token of [pat, "ghs_abcdefghijklmnopqrstuvwxyz0123", "gho_abcdefghijklmnopqrstuvwxyz0123", "xai-abcdefghijklmnopqrstuvwxyz", "xoxb-1234567890-abcdefghij", "ghp_abcdefghijklmnopqrstuvwxyz0123"]) {
    assert.equal(redactCodevalancheDesktopTerminalText(`git push https://x:${token}@github.com/a/b`).includes(token), false, token)
  }
  assert.equal(redactCodevalancheDesktopTerminalText("Authorization: Basic dXNlcjpwYXNzd29yZA=="), "Authorization: Basic <redacted>")
  assert.equal(redactCodevalancheDesktopTerminalText("git status"), "git status")
})
