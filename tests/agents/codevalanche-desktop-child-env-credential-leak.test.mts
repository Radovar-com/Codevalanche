import assert from "node:assert/strict"
import test from "node:test"

import {
  createSafeCodevalancheDesktopOsEnv,
  isCodevalancheDesktopUpdateCredentialKey,
  stripCodevalancheDesktopLoadedProviderApiKeys,
  createSafeCodevalancheDesktopClaudeCliChildEnv,
  createSafeCodevalancheDesktopAnthropicClaudeCliChildEnv,
} from "../../lib/desktop/codevalancheDesktopSafeExecutionEnv.ts"
import { buildCodevalancheCodexApiKeyChildEnv } from "../../lib/desktop/codexCliApiKeyHome.ts"

const providerSentinels = {
  OPENAI_API_KEY: "synthetic-openai", ANTHROPIC_API_KEY: "synthetic-anthropic",
  GEMINI_API_KEY: "synthetic-gemini", DEEPSEEK_API_KEY: "synthetic-deepseek",
  ZAI_API_KEY: "synthetic-zai", PATH: "synthetic-path", SSH_AUTH_SOCK: "synthetic-agent",
}
// The same keys, declared by the shell's runtime delta as loaded from Codevalanche's own store.
const MARKER = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA"
const appLoaded = { ...providerSentinels, [MARKER]: JSON.stringify({ v: 1, added: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "ZAI_API_KEY"], original: {} }) }

test("a selected provider credential survives while foreign keys the app loaded do not", () => {
  assert.deepEqual(stripCodevalancheDesktopLoadedProviderApiKeys(appLoaded, ["ANTHROPIC_API_KEY"]), {
    ANTHROPIC_API_KEY: "synthetic-anthropic", PATH: "synthetic-path", SSH_AUTH_SOCK: "synthetic-agent", [MARKER]: appLoaded[MARKER],
  })
  assert.equal(appLoaded.ZAI_API_KEY, "synthetic-zai", "the source is never mutated")
})

// Owner law (20 Oct 2026): agents see the person's own environment; only Codevalanche's own values are withheld.
test("provider keys the person exported themselves are not stripped", () => {
  assert.deepEqual(stripCodevalancheDesktopLoadedProviderApiKeys(providerSentinels, ["ANTHROPIC_API_KEY"]), providerSentinels)
})

test("Claude native children retain their own credential but no foreign provider keys the app loaded", () => {
  for (const build of [createSafeCodevalancheDesktopClaudeCliChildEnv, createSafeCodevalancheDesktopAnthropicClaudeCliChildEnv]) {
    const child = build(appLoaded)
    for (const key of ["OPENAI_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "ZAI_API_KEY"]) assert.equal(child[key], undefined, key)
    assert.equal(child.SSH_AUTH_SOCK, "synthetic-agent")
    // Owner law (20 Oct 2026): agents see the person's own environment; only Codevalanche's own values are withheld.
    const own = build(providerSentinels)
    for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "ZAI_API_KEY"]) assert.ok(Object.hasOwn(own, key), key)
  }
  assert.equal(createSafeCodevalancheDesktopAnthropicClaudeCliChildEnv(appLoaded).ANTHROPIC_API_KEY, "synthetic-anthropic", "the selected BYOK key")
})

test("Codex API-key child receives no OpenAI key and no app-loaded key because its selected key travels on stdin", () => {
  const child = buildCodevalancheCodexApiKeyChildEnv(appLoaded, "isolated-home")
  assert.deepEqual(Object.fromEntries(Object.entries(child).filter(([key]) => key !== MARKER)), { PATH: "synthetic-path", SSH_AUTH_SOCK: "synthetic-agent", CODEX_HOME: "isolated-home" })
  // Owner law (20 Oct 2026): agents see the person's own environment; only Codevalanche's own values are withheld.
  // The selected route's own names (OPENAI_API_KEY, CODEX_API_KEY) still never compete with the stdin key.
  const own = buildCodevalancheCodexApiKeyChildEnv(providerSentinels, "isolated-home")
  assert.equal(own.OPENAI_API_KEY, undefined)
  assert.equal(own.DEEPSEEK_API_KEY, "synthetic-deepseek")
})

/**
 * An agent child must never inherit a publish credential. On 2026-09-03 an
 * agent running inside the app read the owner's GitHub PAT from its own
 * environment (`CREATOR_DESKTOP_UPDATE_TOKEN`, the pre-rename name) and
 * reported it: only the new `CODEVALANCHE_DESKTOP_UPDATE*` prefix was being
 * stripped.
 */

test("legacy and current update tokens never reach a child; the person's own GitHub tokens do", () => {
  const env = createSafeCodevalancheDesktopOsEnv({
    PATH: "C:\\Windows\\System32",
    CREATOR_DESKTOP_UPDATE_TOKEN: "github_pat_not_real",
    CODEVALANCHE_DESKTOP_UPDATE_TOKEN: "github_pat_not_real_2",
    codevalanche_desktop_update_publish_token: "lowercase-still-stripped",
    GH_TOKEN: "gho_not_real",
    GITHUB_TOKEN: "ghp_not_real",
    gh_pat: "ghp_not_real_3",
    HOME: "C:\\Users\\owner",
  })
  // Owner law (20 Oct 2026): agents see the person's own environment; only Codevalanche's own values are withheld.
  assert.deepEqual(Object.keys(env).sort(), ["GH_TOKEN", "GITHUB_TOKEN", "HOME", "PATH", "gh_pat"])
})

test("the credential-key predicate covers both prefixes and the token suffixes", () => {
  for (const key of [
    "CREATOR_DESKTOP_UPDATE_TOKEN",
    "CODEVALANCHE_DESKTOP_UPDATE_TOKEN",
    "CODEVALANCHE_DESKTOP_UPDATE_FEED_TOKEN",
    "CREATOR_DESKTOP_UPDATE_SIGNING_SECRET",
  ]) {
    assert.equal(isCodevalancheDesktopUpdateCredentialKey(key), true, key)
  }
  // Owner law (20 Oct 2026): agents see the person's own environment; only Codevalanche's own values are withheld.
  for (const key of ["PATH", "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL", "CREATOR_DESKTOP_USER_DATA_DIR", "GH_HOST", "GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT"]) {
    assert.equal(isCodevalancheDesktopUpdateCredentialKey(key), false, key)
  }
})

/**
 * #64 (owner law, 100% natural): the long MCP tool clock Codevalanche hands
 * Claude Code (its approvals wait on the person) is a DEFAULT. The owner's own
 * `MCP_TOOL_TIMEOUT` -- exported, or written in Claude Code's own settings,
 * user or project -- is theirs, and Codevalanche never sets one over it.
 */
test("#64: the MCP tool clock is set only where the owner's environment and Claude settings have none", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs")
  const os = await import("node:os")
  const path = await import("node:path")
  const root = mkdtempSync(path.join(os.tmpdir(), "cv-mcp-clock-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const configDir = path.join(root, "claude-config")
  const workspace = path.join(root, "workspace")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(path.join(workspace, ".claude"), { recursive: true })
  const base = { PATH: "synthetic-path", CLAUDE_CONFIG_DIR: configDir }
  for (const build of [createSafeCodevalancheDesktopClaudeCliChildEnv, createSafeCodevalancheDesktopAnthropicClaudeCliChildEnv]) {
    assert.ok(Number(build(base, { workspaceRoot: workspace }).MCP_TOOL_TIMEOUT) > 0, "nothing of the owner's: the default applies")
    assert.equal(build({ ...base, MCP_TOOL_TIMEOUT: "60000" }).MCP_TOOL_TIMEOUT, "60000", "an exported clock is passed through as is")
  }
  writeFileSync(path.join(workspace, ".claude", "settings.local.json"), JSON.stringify({ env: { MCP_TOOL_TIMEOUT: "45000" } }))
  for (const build of [createSafeCodevalancheDesktopClaudeCliChildEnv, createSafeCodevalancheDesktopAnthropicClaudeCliChildEnv]) {
    assert.equal(build(base, { workspaceRoot: workspace }).MCP_TOOL_TIMEOUT, undefined, "the project's own setting is Claude Code's to apply")
  }
  rmSync(path.join(workspace, ".claude", "settings.local.json"))
  writeFileSync(path.join(configDir, "settings.json"), JSON.stringify({ env: { MCP_TOOL_TIMEOUT: "90000" } }))
  for (const build of [createSafeCodevalancheDesktopClaudeCliChildEnv, createSafeCodevalancheDesktopAnthropicClaudeCliChildEnv]) {
    assert.equal(build(base).MCP_TOOL_TIMEOUT, undefined, "the owner's user setting is Claude Code's to apply")
  }
})
