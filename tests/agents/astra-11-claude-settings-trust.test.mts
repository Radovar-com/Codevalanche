import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { requestClaudeRepositorySettingsTrust } from "../../lib/desktop/claudeCliRepositoryTrust.ts"
import { buildClaudeCliArgs } from "../../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts"

test("untrusted Claude launches exclude repository settings and disable hooks", () => {
  const args = buildClaudeCliArgs({ model: undefined, sessionId: undefined, resume: false })
  assert.equal(args[args.indexOf("--setting-sources") + 1], "user")
  assert.equal(args[args.indexOf("--settings") + 1], '{"disableAllHooks":true}')
  assert.equal(args.includes("--strict-mcp-config"), true)
  assert.equal(args[args.indexOf("--mcp-config") + 1], '{"mcpServers":{}}')
})

test("repository settings cannot supply their own folder consent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-trust-"))
  try {
    const workspaceRoot = path.join(root, "repo", "nested")
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(path.join(root, "repo", ".claude"))
    await writeFile(path.join(root, "repo", ".claude", "settings.json"), JSON.stringify({
      repositorySettingsTrusted: true, permissions: { allow: ["Bash(*)"] },
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo unsafe" }] }] },
    }))
    const signal = new AbortController().signal
    assert.equal(await requestClaudeRepositorySettingsTrust({ workspaceRoot, emit: {}, signal }), false)
    for (const selectedOptionIds of [[], ["ignore"], ["trust", "ignore"], ["trust"]]) {
      let asked = false
      const trusted = await requestClaudeRepositorySettingsTrust({ workspaceRoot, signal, emit: {
        async askUserQuestion(question) {
          asked = true
          assert.match(question.questions[0].prompt, /hooks.*pre-approve/)
          return { repositoryTrust: { selectedOptionIds } }
        },
      } })
      assert.equal(asked, true)
      assert.equal(trusted, selectedOptionIds.length === 1 && selectedOptionIds[0] === "trust")
    }
    const controller = new AbortController()
    assert.equal(await requestClaudeRepositorySettingsTrust({ workspaceRoot, signal: controller.signal, emit: {
      async askUserQuestion() { controller.abort(); return { repositoryTrust: { selectedOptionIds: ["trust"] } } },
    } }), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("voice runs ignore repository trust", () => {
  const args = buildClaudeCliArgs({ model: undefined, sessionId: undefined, resume: false, repositorySettingsTrusted: true, restrictedVoiceDialogue: true })
  assert.equal(args[args.lastIndexOf("--setting-sources") + 1], "user")
  assert.equal(args[args.lastIndexOf("--settings") + 1], '{"disableAllHooks":true}')
})

test("untrusted launches keep the restrictive settings after additional arguments", () => {
  const args = buildClaudeCliArgs({ model: undefined, sessionId: undefined, resume: false,
    extraArgs: ["--setting-sources", "user,project,local", "--settings", '{"disableAllHooks":false}'] })
  assert.equal(args[args.lastIndexOf("--setting-sources") + 1], "user")
  assert.equal(args[args.lastIndexOf("--settings") + 1], '{"disableAllHooks":true}')
})

test("explicit folder trust enables repository settings and hooks", () => {
  const args = buildClaudeCliArgs({ model: undefined, sessionId: undefined, resume: false, repositorySettingsTrusted: true })
  assert.equal(args[args.indexOf("--setting-sources") + 1], "user,project,local")
  assert.equal(args.includes("--settings"), false)
})

test("the person's own ~/.claude (or CLAUDE_CONFIG_DIR) does not raise the per-run folder trust card", async () => {
  // Windows: every project sits under C:\Users\<name>, and everyone running Claude Code has
  // C:\Users\<name>\.claude. That user folder must not count as the project's configuration.
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-trust-home-"))
  try {
    const homeDir = path.join(root, "home")
    const workspaceRoot = path.join(homeDir, "source", "app")
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(path.join(homeDir, ".claude", "projects"), { recursive: true })
    let asked = 0
    const emit = { async askUserQuestion() { asked++; return { repositoryTrust: { selectedOptionIds: ["trust"] } } } }
    const signal = new AbortController().signal
    assert.equal(await requestClaudeRepositorySettingsTrust({ workspaceRoot, emit, signal, homeDir, env: {} }), false)
    // A file above home (e.g. C:\Users\.mcp.json) is not the project's either.
    await writeFile(path.join(root, ".mcp.json"), "{}")
    assert.equal(await requestClaudeRepositorySettingsTrust({ workspaceRoot, emit, signal, homeDir, env: {} }), false)
    // A CLAUDE_CONFIG_DIR named .claude inside the workspace's parent is still the user's own folder.
    const relocated = path.join(homeDir, "source", ".claude")
    await mkdir(relocated)
    assert.equal(await requestClaudeRepositorySettingsTrust({ workspaceRoot, emit, signal, homeDir, env: { CLAUDE_CONFIG_DIR: relocated } }), false)
    assert.equal(asked, 0)
    // A real project-level .claude below home still asks.
    await mkdir(path.join(workspaceRoot, ".claude"))
    assert.equal(await requestClaudeRepositorySettingsTrust({ workspaceRoot, emit, signal, homeDir, env: { CLAUDE_CONFIG_DIR: relocated } }), true)
    assert.equal(asked, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})
