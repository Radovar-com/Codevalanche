import path from "node:path"

// Evaluate before any product module: a generic Playwright invocation must
// never let this native-boundary fixture use the real desktop profile.
const root = process.env.CODEVALANCHE_OFFLINE_READINESS_ROOT
if (!root || !path.isAbsolute(root)) throw new Error("offline_readiness_private_root_required: run npm run test:offline-readiness")
const relative = path.relative(process.cwd(), root)
if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("offline_readiness_root_outside_worktree")
for (const [name, leaf] of [
  ["CODEVALANCHE_DESKTOP_USER_DATA_DIR", "user-data"], ["CODEVALANCHE_WORKSPACE_ROOT", "workspaces"],
  ["CODEVALANCHE_AGENT_EVENT_LOG_ROOT", "agent-events"], ["CODEVALANCHE_DESKTOP_USAGE_STORE_PATH", "usage.json"],
] as const) {
  if (path.resolve(process.env[name] ?? "") !== path.join(root, leaf)) throw new Error(`offline_readiness_locator_mismatch:${name}`)
}
