// Feed synthetic provider frames to the collector one line at a time.
import { readFileSync } from "node:fs"
import { createClaudeCliStreamCollector } from "../../../compat/motor-node/retained-claude/lib/desktop/claudeCliRunHelpers.ts"

export function readFrames(fixture: string): { lines: string[]; sessionId: string } {
  const text = readFileSync(new URL(`../../_fixtures/claude-2.1.287-real-frames/${fixture}`, import.meta.url), "utf8")
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
  const sessionId = (JSON.parse(lines[0]!) as { session_id: string }).session_id
  return { lines, sessionId }
}

export function createCollectorOnFrames(input: {
  sessionId: string
  usageEnv: Record<string, string | undefined>
  usageConnectionId?: string | null
  usageConnectionScope?: "active" | "profile"
  modelId?: string
}) {
  return createClaudeCliStreamCollector(
    { started() {}, stdout() {}, stderr() {}, evidence() {}, exited() {} } as never,
    {
      expectedIdentity: { modelId: input.modelId ?? "claude-sonnet-5", sessionId: input.sessionId, abort() {} },
      publishSubscriptionUsage: true,
      usageEnv: input.usageEnv,
      usageConnectionId: input.usageConnectionId ?? "anthropic-cli:fixture",
      usageConnectionScope: input.usageConnectionScope ?? "active",
      planTier: "max",
    },
  )
}

export function feedLines(collector: ReturnType<typeof createCollectorOnFrames>, lines: readonly string[]): void {
  for (const line of lines) collector.ingestStdout(`${line}\n`)
}
