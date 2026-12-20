import { lstat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import type { CodevalancheAgentRunOwnerStreamEmitter } from "../agent/codevalancheAgentRunOwner.ts"

export async function requestClaudeRepositorySettingsTrust(input: {
  workspaceRoot: string
  emit: Pick<CodevalancheAgentRunOwnerStreamEmitter, "askUserQuestion">
  signal: AbortSignal
  // The run's environment (CLAUDE_CONFIG_DIR) and home folder; tests pin both, the app takes the process's own.
  env?: Readonly<Record<string, string | undefined>>
  homeDir?: string
}): Promise<boolean> {
  if (!input.emit.askUserQuestion || input.signal.aborted) return false
  // Windows paths compare without case, so C:\Users\dev and c:\users\dev are the same folder.
  const key = (value: string) => { const resolved = path.resolve(/*turbopackIgnore: true*/ value); return process.platform === "win32" ? resolved.toLowerCase() : resolved }
  // The person's own Claude folder (~/.claude, or CLAUDE_CONFIG_DIR) holds their user settings,
  // credentials and session store. Those load on every run anyway (--setting-sources user), so
  // they are not "this folder's configuration" and must never raise the per-run trust card.
  // RETIRED HERE: the walk went all the way to the drive root, so on Windows every project under
  // C:\Users\<name> matched C:\Users\<name>\.claude and every turn stopped at "Folder trust".
  const home = key(input.homeDir ?? os.homedir())
  const configDir = (input.env ?? process.env).CLAUDE_CONFIG_DIR?.trim()
  const userConfig = new Set([path.join(home, ".claude"), ...(configDir ? [key(configDir)] : [])])
  let folder = path.resolve(/*turbopackIgnore: true*/ input.workspaceRoot)
  let found = false
  while (true) {
    // Stop at the home folder: home and the folders above it hold the person's own Claude setup,
    // not a repository's. A workspace outside home still walks to the root (parent-folder config
    // there is exactly what Astra 11 guards against).
    if (key(folder) === home) break
    for (const name of [".claude", ".mcp.json"]) {
      if (userConfig.has(key(path.join(/*turbopackIgnore: true*/ folder, name)))) continue
      try {
        await lstat(path.join(/*turbopackIgnore: true*/ folder, name))
        found = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false
      }
    }
    const parent = path.dirname(folder)
    if (parent === folder) break
    folder = parent
  }
  if (!found || input.signal.aborted) return false
  const answers = await input.emit.askUserQuestion({
    requestId: `claude_repository_trust_${randomUUID()}`,
    signal: input.signal,
    questions: [{
      id: "repositoryTrust", header: "Folder trust", multiSelect: false, allowOther: false,
      prompt: "Trust this folder's Claude configuration for this run? Project and parent-folder settings can run hooks, start MCP servers and pre-approve tools. Choose Ignore to run without repository settings or hooks.",
      options: [{ id: "ignore", label: "Ignore repository settings" }, { id: "trust", label: "Trust folder for this run" }],
    }],
  })
  const selected = answers.repositoryTrust?.selectedOptionIds
  return !input.signal.aborted && selected?.length === 1 && selected[0] === "trust"
}
