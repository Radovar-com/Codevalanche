"use client"
import { GitBranch } from "@/components/ui/icons"
import { EventLine } from "@/components/ui/event-line"
import type { ProjectsOverviewTask } from "../../../lib/projects/codevalancheProjectsView.ts"
import { codevalancheStudioRemoteLine, type RemoteLineKey } from "./codevalancheStudioRemoteLine.ts"

export function CodevalancheStudioAgentRemote({ remote, t }: {
  remote: ProjectsOverviewTask["remote"]
  t: (key: RemoteLineKey, values?: Record<string, string | number>) => string
}) {
  const lines = codevalancheStudioRemoteLine(remote)
  if (!lines.length) return null
  return <EventLine data-testid="agent-remote" tone={remote?.fetch === "failed" || (remote?.behind ?? 0) > 0 ? "warning" : "neutral"} icon={<GitBranch />}>
    {lines.map(line => t(line.key, line.values)).join(" · ")}
  </EventLine>
}
