import { getEnvironment } from '../config/environment.ts'
/**
 * W6 item 7: progressive disclosure of the tools CODEVALANCHE adds to a run.
 *
 * WHAT IT COVERS. Only what Codevalanche itself puts in front of a model: the
 * Computer Use, built-in browser, preview, peer and wake/monitor tools, offered to Codex
 * (including the local engine, which runs through Codex) as `dynamicTools`
 * and to Claude Code through the run's own MCP server
 * (`codevalancheDesktopClaudePermissionBridge.ts`). Codevalanche injects no
 * skill text of its own: the skills a person installs reach Claude Code as a
 * `--plugin-dir` and Codex through its own skills list, and both harnesses
 * already disclose those natively (name and description first, the SKILL.md
 * body on demand). Nothing here touches a native skill or a native tool.
 *
 * WHAT CHANGES. With the feature on, each of our tools keeps its name and
 * argument schema (a model needs both to call it) but its description is cut
 * to one line: its first sentence plus every later sentence that states a
 * rule (a refusal, an approval the call waits for, a consumed snapshot,
 * untrusted or advisory content, "only"/"never"/"again"). Those rules stay in
 * the prompt, so a model that never opens the guide still follows them; only
 * the explanatory sentences move behind `read_tool_guide`, which returns the
 * whole description of any of our tools on demand.
 *
 * KILL SWITCH. Remote feature id `progressiveSkills`. Switched off, the tool
 * lists are exactly what they were before this file existed (same objects,
 * no guide tool). A guide call that still arrives — a thread started while
 * the feature was on keeps its declared tools on resume — is still answered,
 * because answering a read of our own text can never do harm.
 */
import { listCodevalancheBrowserMcpTools } from "./codevalancheDesktopBrowserTools.ts"
import { listCodevalancheComputerUseMcpTools } from "./codevalancheDesktopComputerUseTools.ts"
import { listCodevalanchePeerMcpTools } from "./codevalancheDesktopPeerTools.ts"
import { listCodevalanchePreviewMcpTools } from "./codevalancheDesktopPreviewTools.ts"
import { listCodevalancheWakeMcpTools } from "./codevalancheDesktopWakeTools.ts"
import { isCodevalancheFeatureRemotelyDisabled } from "./codevalancheDesktopRemoteKillSwitch.ts"

export const CODEVALANCHE_PROGRESSIVE_TOOLS_FEATURE_ID = "progressiveSkills"
export const CODEVALANCHE_TOOL_GUIDE_NAME = "read_tool_guide"
/** The env flag the run's MCP server reads; present only when the feature is on. */
export const CODEVALANCHE_PROGRESSIVE_TOOLS_ENV = "CODEVALANCHE_PROGRESSIVE_TOOLS"

/** The longest one-line summary kept in the prompt. */
const SUMMARY_MAX_CHARS = 160

const CODEVALANCHE_TOOL_GUIDE_DESCRIPTION =
  "Read the full description of one of Codevalanche's tools; their descriptions here keep only the first sentence and the rules."

type DescribedTool = Readonly<{ name: string; description: string }>

/** On unless a verified signed feed switched `progressiveSkills` off. */
export function isCodevalancheProgressiveToolDisclosureEnabled(
  env: NodeJS.ProcessEnv = getEnvironment(),
): boolean {
  return !isCodevalancheFeatureRemotelyDisabled(CODEVALANCHE_PROGRESSIVE_TOOLS_FEATURE_ID, env)
}

/**
 * A sentence that tells the model what it may, must or must not do, or what
 * happens to its state. Matched by words, not by tool, so a tool added later
 * keeps its rules in the prompt without a list to update.
 */
const RULE_SENTENCE =
  /\b(?:refus\w*|never|only|must|untrusted|advisory|asked|approv\w*|waits?|consum\w*|fresh|again|denied|password|treat|do not|don't|avoid|read-only|pixels?)\b/iu

function capFirstSentence(sentence: string): string {
  // A first sentence that itself states a rule is never cut mid-rule.
  if (sentence.length <= SUMMARY_MAX_CHARS || RULE_SENTENCE.test(sentence)) return sentence
  const cut = sentence.slice(0, SUMMARY_MAX_CHARS - 1)
  const lastSpace = cut.lastIndexOf(" ")
  return `${(lastSpace > SUMMARY_MAX_CHARS / 2 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:(]+$/u, "")}…`
}

/**
 * One line: the first sentence (at most 160 characters, cut at a word with an
 * ellipsis, unless it states a rule itself) followed, unchanged, by every later sentence that states a rule.
 * A description with nothing explanatory to drop comes back unchanged.
 */
export function summarizeCodevalancheToolDescription(description: string): string {
  const flat = description.replace(/\s+/gu, " ").trim()
  const sentences = flat.match(/\S.*?(?:[.!?](?=\s|$)|$)/gu) ?? [flat]
  const [first = flat, ...rest] = sentences
  return [capFirstSentence(first), ...rest.filter((sentence) => RULE_SENTENCE.test(sentence))].join(" ")
}

/** Name → one-line summary, for the tools whose summary is shorter than their description. */
export function buildCodevalancheToolSummaries(tools: readonly DescribedTool[]): Record<string, string> {
  const summaries: Record<string, string> = {}
  for (const tool of tools) {
    const summary = summarizeCodevalancheToolDescription(tool.description)
    if (summary !== tool.description) summaries[tool.name] = summary
  }
  return summaries
}

function guideInputSchema(names: readonly string[]): Readonly<Record<string, unknown>> {
  return {
    type: "object",
    properties: { name: { type: "string", enum: [...names], description: "The tool's name, as listed." } },
    required: ["name"],
    additionalProperties: false,
  }
}

/** The guide as an MCP tool (Claude Code). */
export function buildCodevalancheToolGuideMcpTool(names: readonly string[]) {
  return {
    name: CODEVALANCHE_TOOL_GUIDE_NAME,
    description: CODEVALANCHE_TOOL_GUIDE_DESCRIPTION,
    inputSchema: guideInputSchema(names),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }
}

/** The guide as a Codex dynamic tool. */
export function buildCodevalancheToolGuideDynamicTool(names: readonly string[]) {
  return {
    type: "function" as const,
    name: CODEVALANCHE_TOOL_GUIDE_NAME,
    description: CODEVALANCHE_TOOL_GUIDE_DESCRIPTION,
    deferLoading: false,
    inputSchema: guideInputSchema(names),
  }
}

/**
 * The list a run offers. Switched off, or with nothing to shorten, the input
 * array itself comes back (the exact previous offer). Switched on, every tool
 * keeps its name and schema with a one-line description, and the guide tool
 * is added for the ones that were shortened.
 */
export function discloseCodevalancheDynamicToolsProgressively<T extends DescribedTool>(
  tools: readonly T[],
  enabled: boolean,
): readonly (T | ReturnType<typeof buildCodevalancheToolGuideDynamicTool>)[] {
  if (!enabled) return tools
  const summaries = buildCodevalancheToolSummaries(tools)
  const shortened = Object.keys(summaries)
  if (shortened.length === 0) return tools
  return [
    ...tools.map((tool) => summaries[tool.name] ? { ...tool, description: summaries[tool.name]! } : tool),
    buildCodevalancheToolGuideDynamicTool(shortened),
  ]
}

/** Every tool Codevalanche can offer, with its full description. */
function listEveryCodevalancheTool(): readonly DescribedTool[] {
  return [
    ...listCodevalancheComputerUseMcpTools(),
    ...listCodevalancheBrowserMcpTools(true),
    ...listCodevalanchePeerMcpTools(),
    ...listCodevalanchePreviewMcpTools(true),
    ...listCodevalancheWakeMcpTools(true), // W6 items 16-17, integrated with item 7 in lot 18
  ]
}

/** The guide's answer for one tool: its name and its whole description. */
function formatCodevalancheToolGuide(tool: DescribedTool): string {
  return `${tool.name}\n\n${tool.description}`
}

export type CodevalancheToolGuideResult = Readonly<{ ok: boolean; text: string }>

/** Answers a guide call; an unknown name says which names exist. */
export function readCodevalancheToolGuide(
  args: unknown,
  tools: readonly DescribedTool[] = listEveryCodevalancheTool(),
): CodevalancheToolGuideResult {
  const name = typeof args === "object" && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>).name
    : undefined
  const tool = typeof name === "string" ? tools.find((entry) => entry.name === name.trim()) : undefined
  if (!tool) {
    return { ok: false, text: `Unknown Codevalanche tool. Known tools: ${tools.map((entry) => entry.name).join(", ")}.` }
  }
  return { ok: true, text: formatCodevalancheToolGuide(tool) }
}

export function projectCodevalancheToolGuideCodexResult(result: CodevalancheToolGuideResult) {
  return { success: result.ok, contentItems: [{ type: "inputText" as const, text: result.text }] }
}

/** The Claude Code name of the guide, pre-allowed: reading our own text never needs a prompt. */
export function codevalancheToolGuideClaudeAllowedToolName(serverName = "codevalanche_permission"): string {
  return `mcp__${serverName}__${CODEVALANCHE_TOOL_GUIDE_NAME}`
}
