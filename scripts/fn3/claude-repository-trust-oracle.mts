// L1b2: the per-run Claude folder-trust card (Astra 11,
// lib/desktop/claudeCliRepositoryTrust.ts), for
// codevalanche-agent-runtime/src/runtime/claude_repository_trust.rs.
//
// Runs Node's real `requestClaudeRepositorySettingsTrust` over synthetic
// folder layouts (a scratch root; `homeDir` and `env` are pinned, so no real
// ~/.claude is read): whether the card is asked, the exact card it asks, and
// the run's trust for each answer. Paths are written relative to the case's
// scratch root. Windows' case-insensitive comparison is not exercised here
// (POSIX oracle); the Rust unit tests cover it beside the code.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { requestClaudeRepositorySettingsTrust } from "../../lib/desktop/claudeCliRepositoryTrust.ts"

assert.equal(process.version, "v24.18.1")
type Entry = { path: string, kind: "dir" | "file" | "symlink", target?: string }
type Case = { id: string, entries: Entry[], workspace: string, home: string, configDir?: string, abortAfterAnswer?: boolean }
const answers = [[], ["ignore"], ["trust", "ignore"], ["trust"]]
const cases: Case[] = [
  { id: "nothing-anywhere", entries: [{ path: "w/repo", kind: "dir" }], workspace: "w/repo", home: "h" },
  { id: "parent-claude-outside-home", entries: [{ path: "w/repo/nested", kind: "dir" }, { path: "w/repo/.claude", kind: "dir" }], workspace: "w/repo/nested", home: "h" },
  { id: "own-mcp-json", entries: [{ path: "w/repo", kind: "dir" }, { path: "w/repo/.mcp.json", kind: "file" }], workspace: "w/repo", home: "h" },
  { id: "claude-file-not-folder", entries: [{ path: "w/repo", kind: "dir" }, { path: "w/repo/.claude", kind: "file" }], workspace: "w/repo", home: "h" },
  { id: "dangling-symlink", entries: [{ path: "w/repo", kind: "dir" }, { path: "w/repo/.claude", kind: "symlink", target: "missing" }], workspace: "w/repo", home: "h" },
  { id: "home-claude-only", entries: [{ path: "h/source/app", kind: "dir" }, { path: "h/.claude/projects", kind: "dir" }], workspace: "h/source/app", home: "h" },
  { id: "above-home-mcp", entries: [{ path: "h/source/app", kind: "dir" }, { path: ".mcp.json", kind: "file" }, { path: "h/.mcp.json", kind: "file" }], workspace: "h/source/app", home: "h" },
  { id: "inside-home-project-claude", entries: [{ path: "h/source/app", kind: "dir" }, { path: "h/source/.claude", kind: "dir" }, { path: "h/.claude", kind: "dir" }], workspace: "h/source/app", home: "h" },
  { id: "workspace-is-home", entries: [{ path: "h/.mcp.json", kind: "file" }, { path: "h/.claude", kind: "dir" }], workspace: "h", home: "h" },
  { id: "config-dir-excluded", entries: [{ path: "w/repo", kind: "dir" }, { path: "w/.claude", kind: "dir" }], workspace: "w/repo", home: "h", configDir: "w/.claude" },
  { id: "config-dir-padded", entries: [{ path: "w/repo", kind: "dir" }, { path: "w/.claude", kind: "dir" }], workspace: "w/repo", home: "h", configDir: "  w/.claude\t" },
  { id: "config-dir-blank", entries: [{ path: "w/repo", kind: "dir" }, { path: "w/.claude", kind: "dir" }], workspace: "w/repo", home: "h", configDir: "   " },
  { id: "config-dir-but-mcp-beside", entries: [{ path: "w/repo", kind: "dir" }, { path: "w/.claude", kind: "dir" }, { path: "w/.mcp.json", kind: "file" }], workspace: "w/repo", home: "h", configDir: "w/.claude" },
  { id: "config-dir-elsewhere", entries: [{ path: "w/repo", kind: "dir" }, { path: "w/repo/.claude", kind: "dir" }, { path: "c/.claude", kind: "dir" }], workspace: "w/repo", home: "h", configDir: "c/.claude" },
  { id: "unnormalized-workspace", entries: [{ path: "w/repo/a", kind: "dir" }, { path: "w/repo/.mcp.json", kind: "file" }], workspace: "w/repo/a/../a/./", home: "h" },
  { id: "unnormalized-home", entries: [{ path: "h/source/app", kind: "dir" }, { path: ".claude", kind: "dir" }], workspace: "h/source/app", home: "h/./sub/../" },
  { id: "workspace-is-a-file", entries: [{ path: "w/repo", kind: "file" }, { path: "w/.claude", kind: "dir" }], workspace: "w/repo", home: "h" },
  { id: "abort-after-answer", entries: [{ path: "w/repo/.claude", kind: "dir" }], workspace: "w/repo", home: "h", abortAfterAnswer: true },
]

const out = []
for (const c of cases) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-trust-oracle-")))
  try {
    for (const entry of c.entries) {
      const at = path.join(root, entry.path)
      fs.mkdirSync(path.dirname(at), { recursive: true })
      if (entry.kind === "dir") fs.mkdirSync(at, { recursive: true })
      else if (entry.kind === "file") fs.writeFileSync(at, "{}")
      else fs.symlinkSync(entry.target!, at)
    }
    const abs = (p: string) => p === "" ? root : `${root}/${p}`
    const env = c.configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: c.configDir.replace(/^(\s*)(.*?)(\s*)$/u, (_, a, p, b) => p ? `${a}${abs(p)}${b}` : `${a}${b}`) }
    const runs = []
    for (const selectedOptionIds of answers) {
      let card: unknown = null
      const controller = new AbortController()
      const trusted = await requestClaudeRepositorySettingsTrust({
        workspaceRoot: abs(c.workspace), homeDir: abs(c.home), env, signal: controller.signal,
        emit: {
          async askUserQuestion(question) {
            const { signal, ...rest } = question
            assert.equal(signal, controller.signal)
            assert.match(rest.requestId, /^claude_repository_trust_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
            card = { ...rest, requestId: "claude_repository_trust_<uuid>" }
            if (c.abortAfterAnswer) controller.abort()
            return { repositoryTrust: { selectedOptionIds } }
          },
        },
      })
      runs.push({ answer: selectedOptionIds, asked: card !== null, card, trusted })
    }
    // A run without a question channel, or already stopped, never asks.
    const silent = await requestClaudeRepositorySettingsTrust({ workspaceRoot: abs(c.workspace), homeDir: abs(c.home), env, signal: new AbortController().signal, emit: {} })
    const stopped = new AbortController(); stopped.abort()
    let askedStopped = false
    const aborted = await requestClaudeRepositorySettingsTrust({ workspaceRoot: abs(c.workspace), homeDir: abs(c.home), env, signal: stopped.signal, emit: { async askUserQuestion() { askedStopped = true; return {} } } })
    assert.equal(silent, false); assert.equal(aborted, false); assert.equal(askedStopped, false)
    const asked = runs[0].asked
    assert.ok(runs.every(r => r.asked === asked))
    out.push({ ...c, asked, card: runs[0].card, runs: runs.map(({ answer, trusted }) => ({ answer, trusted })) })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
fs.writeFileSync("tests/fixtures/fn3-agent-runtime/claude-repository-trust-node.json", JSON.stringify({ cases: out }, null, 1) + "\n")
console.log(JSON.stringify({ cases: out.length, asked: out.filter(c => c.asked).length }))
