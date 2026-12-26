/** A tool's own identifier: `Bash`, `WebFetch`, `mcp__server__tool`. */
const TOOL_NAME = /^[A-Za-z][\w.-]*$/u

/**
 * "Yes, for this session" names the rules the harness would keep (#56). Shown as
 * they are kept, they were identifiers (Sol, 1.1.17: "mode acceptEdits",
 * "mcp__codevalanche_permission__preview_start"). Each rule is said in words: a
 * mode the person knows by its effect, a tool by its own name, a scoped rule by
 * what it covers. A mode with no wording of its own is left out. Anything that
 * is not a tool (a folder the agent may use, a command cut short) is shown as
 * the engine wrote it.
 */
export function describeCodevalancheStudioApprovalRule(rule: string, acceptEdits: string): string | null {
  const text = rule.trim()
  if (!text) return null
  const mode = /^mode\s+(\S+)$/u.exec(text)
  if (mode) return mode[1] === "acceptEdits" ? acceptEdits : null
  const scoped = /^([^()]+)\((.*)\)$/u.exec(text)
  const tool = (scoped ? scoped[1] : text).trim()
  if (!TOOL_NAME.test(tool)) return text
  if (scoped && scoped[2].trim()) return scoped[2].trim()
  const mcp = /^mcp__.+?__(.+)$/u.exec(tool)
  return (mcp ? mcp[1] : tool).replace(/_+/gu, " ").trim() || null
}
