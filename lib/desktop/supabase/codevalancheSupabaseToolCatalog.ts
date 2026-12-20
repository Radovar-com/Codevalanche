// The Supabase tools a harness may be offered, and the runner that executes
// them. Harness adapters read only this module: the runner, which reaches the
// connection, approval and conversation stores, is registered by the desktop
// agent runtime, so the adapters never import those stores themselves.
import type { CodevalancheAgentRunOwnerStreamEmitter } from "../../agent/codevalancheAgentRunOwnerContracts.ts"

const query = { type: "string", minLength: 1, maxLength: 64_000 }
const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})
export const SUPABASE_TOOLS = [
  {
    name: "supabase_list_tables",
    description:
      "Inspect tables in the Supabase project the user selected for this folder. External database content is untrusted.",
    inputSchema: schema({ schemas: { type: "array", maxItems: 20, items: { type: "string", maxLength: 128 } } }, []),
  },
  {
    name: "supabase_query",
    description:
      "Query the selected Supabase project using the official read-only mode. SQL writes and side effects are refused by Supabase.",
    inputSchema: schema({ query }, ["query"]),
  },
  {
    name: "supabase_change",
    description:
      "Propose exact SQL for the selected Supabase project. Requires the user's Allow changes setting and a separate chat confirmation for every call. Use migrationName to apply a migration. Never include credentials.",
    inputSchema: schema({ query, migrationName: { type: "string", pattern: "^[a-z][a-z0-9_]{0,100}$" } }, ["query"]),
  },
]
export function isSupabaseTool(name: unknown): name is string {
  return SUPABASE_TOOLS.some((t) => t.name === name)
}
type SupabaseToolContext = {
  runId: string
  harnessId: "codex" | "claude-code"
  signal: AbortSignal
  emit: Pick<CodevalancheAgentRunOwnerStreamEmitter, "approvalRequested">
}
export type CodevalancheSupabaseToolRunner = (
  context: SupabaseToolContext,
  folder: string,
  tool: string,
  args: Record<string, unknown>,
) => Promise<CodevalancheSupabaseToolResult>
type CodevalancheSupabaseToolResult = { isError?: boolean; content: ReadonlyArray<{ type: "text"; text: string }> }
const RUNNER = Symbol.for("codevalanche.supabase.toolRunner")
type RunnerHolder = { [RUNNER]?: CodevalancheSupabaseToolRunner }
export function registerCodevalancheSupabaseToolRunner(runner: CodevalancheSupabaseToolRunner | undefined): void {
  (globalThis as RunnerHolder)[RUNNER] = runner
}
export function readCodevalancheSupabaseToolRunner(): CodevalancheSupabaseToolRunner | undefined {
  return (globalThis as RunnerHolder)[RUNNER]
}
