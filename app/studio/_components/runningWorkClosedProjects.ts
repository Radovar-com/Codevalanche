import type { CodevalancheRunningWorkItem } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import { subscribeToKnownStateSource } from "../../../lib/desktop/notifications/observeStateWithQuietFallback.ts"
import { CodevalancheProjectsClientError } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import { isStudioEngineProjectFollowed } from "./codevalancheStudioEngineState.ts"
import { fetchCodevalancheStudioProjectsView } from "./codevalancheStudioProjectsSettingsModel.ts"

/** The project settles a moment after its last run left the list: how long after it to look again. */
const SETTLING_MS = [2_000, 10_000, 60_000]

type Closed = { runs: string; reading: boolean; again: boolean; looks: number; timer?: ReturnType<typeof setTimeout> }

/**
 * Projects with work that no pane follows, also the ones never opened since the app started. Each is read when its
 * runs change and when a request changes, never on a clock. `seen` answers whether the project's end is still to come.
 */
export function observeClosedProjects(seen: (workspaceId: string, view: ProjectsOverviewView) => boolean) {
  const projects = new Map<string, Closed>()
  let scope: string | null = null
  let releaseRequests: (() => void) | null = null
  let abort = new AbortController()

  function forget() {
    abort.abort()
    abort = new AbortController()
    for (const project of projects.values()) clearTimeout(project.timer)
    projects.clear()
    releaseRequests?.()
    releaseRequests = null
  }

  async function read(workspaceId: string, project: Closed) {
    clearTimeout(project.timer)
    if (project.reading) { project.again = true; return }
    if (isStudioEngineProjectFollowed(workspaceId)) return
    project.reading = true
    const { signal } = abort
    const view = await fetchCodevalancheStudioProjectsView<ProjectsOverviewView>(workspaceId, "overview", {}, signal)
      .catch(error => error instanceof CodevalancheProjectsClientError ? "none" as const : null)
    if (signal.aborted || scope !== notificationSessionScope()) return
    project.reading = false
    // A project without a Coordinator has nothing to say here. A read that got no answer is tried again like an unsettled one.
    const open = view === "none" ? false : view ? !!view.coordinatorConversationId && !isStudioEngineProjectFollowed(workspaceId) && seen(workspaceId, view) : true
    if (project.again) { project.again = false; void read(workspaceId, project); return }
    if (!open || project.runs || project.looks >= SETTLING_MS.length) return
    project.timer = setTimeout(() => void read(workspaceId, project), SETTLING_MS[project.looks++])
  }

  return {
    /** Every confirmed answer of the running work list. */
    runs(items: readonly CodevalancheRunningWorkItem[]) {
      const current = notificationSessionScope()
      if (scope !== current) { forget(); scope = current }
      if (!current) return
      const listed = new Map<string, string[]>()
      for (const { workspaceId, runId, attentionId } of items) {
        if (workspaceId) listed.set(workspaceId, [...listed.get(workspaceId) ?? [], `${runId} ${attentionId ?? ""}`])
      }
      for (const workspaceId of new Set([...projects.keys(), ...listed.keys()])) {
        const runs = (listed.get(workspaceId) ?? []).sort().join("\n")
        const project = projects.get(workspaceId) ?? { runs: "", reading: false, again: false, looks: 0 }
        if (project.runs === runs) continue
        projects.set(workspaceId, project)
        project.runs = runs
        project.looks = 0
        void read(workspaceId, project)
      }
      // The Coordinator can ask while its turn goes on: no run changes then.
      if (projects.size) releaseRequests ??= subscribeToKnownStateSource("approvals", () => {
        for (const [workspaceId, project] of projects) if (project.runs) void read(workspaceId, project)
      })
    },
    /** This project's kept overview is older than what is read here. */
    reads: (workspaceId: string) => projects.has(workspaceId) && !isStudioEngineProjectFollowed(workspaceId),
    release: forget,
  }
}
