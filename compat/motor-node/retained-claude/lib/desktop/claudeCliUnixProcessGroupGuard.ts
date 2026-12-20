/**
 * #73: the Claude Code spelling of the shared Unix process-group guard. The
 * guard itself lives in `codevalancheUnixProcessGroupGuard.ts`, used by every
 * harness the sidecar spawns directly (owner, 11 Oct 2026: a rule for one
 * harness is a rule for all); this path stays for the Claude callers.
 */
export {
  endTrackedCodevalancheUnixProcessGroups as endTrackedClaudeCliUnixProcessGroups,
  guardCodevalancheUnixProcessGroup as guardClaudeCliUnixProcessGroup,
} from "../../../../../lib/desktop/codevalancheUnixProcessGroupGuard.ts"
