import React from "react"
import { createRoot } from "react-dom/client"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useCodevalancheStudioPanes } from "@/app/studio/_components/useCodevalancheStudioPanes"
import { CodevalancheStudioPaneWorkspace } from "@/app/studio/_components/CodevalancheStudioPaneWorkspace"
import { CodevalancheStudioPaneHost } from "@/app/studio/_components/CodevalancheStudioPaneHost"
import { CodevalancheStudioPaneBar } from "@/app/studio/_components/CodevalancheStudioPaneBar"
import { CodevalancheStudioProjectWorkerPanel } from "@/app/studio/_components/CodevalancheStudioProjectWorkerPanel"
import { useCodevalancheStudioProjectWorker } from "@/app/studio/_components/useCodevalancheStudioProjectWorker"
import { requestCodevalancheProjectWorkerOpen } from "@/app/studio/_components/codevalancheStudioProjectWorkerOpenRequest"
const fixture = window as any
const subject = { tenantId: "tenant", userId: "owner" }
fixture.__requests = []; fixture.__sends = []; fixture.__mounts = 0
window.fetch = async (url, init = {}) => {
  const pathname = new URL(String(url), location.href).pathname
  if (pathname.endsWith("/settings")) return Response.json({ ok: true, settings: {}, providerReadiness: [] })
  const page = pathname.endsWith("/conversation")
  const id = pathname.match(/conversations\/([^/]+)\/report/)?.[1] ?? new URL(String(url), location.href).searchParams.get("conversationId")
  if (!id) throw Error("Unexpected request " + pathname)
  return new Promise(resolve => fixture.__requests.push({ id, method: init.method ?? "GET", release: (fail = false) => resolve(fail ? Response.json({ ok: false }, { status: 503 }) : Response.json({
    ok: true, ...(page ? { slice: { selectedConversationId: id, conversationReport: { workspaceId: "w1", entries: [{ id: "older", kind: "agent", body: "Older words", createdAt: "2026-11-01T01:00:00Z" }], entryTotal: 2 } }, revision: "older-revision" }
      : { report: { workspaceId: "w1", entries: [{ id: "newest", kind: "agent", body: "Newest words", createdAt: "2026-11-02T01:00:00Z" }], entryTotal: 2, modelId: id === "a" ? "model-a" : "model-b", permissionMode: id === "a" ? "read-only" : "full-access" }, agentLoopHistory: [] }),
  })) }))
}
function Main() {
  const [draft, setDraft] = React.useState("Coordinator draft")
  React.useEffect(() => { fixture.__mounts++ }, [])
  return <><h1>Coordinator</h1><textarea aria-label="Coordinator composer" value={draft} onChange={event => setDraft(event.target.value)} style={{ marginTop: "auto", height: 100 }} /></>
}
function App() {
  const [workspaceId, setWorkspaceId] = React.useState("w1"), composerHostRef = React.useRef(null), conversationId = "coordinator-" + workspaceId
  const panes = useCodevalancheStudioPanes({ workspaceId, conversationId, composerHostRef })
  const worker = useCodevalancheStudioProjectWorker({ ...subject, workspaceId, coordinatorConversationId: conversationId, conversationId, panes })
  fixture.__open = (id: string) => requestCodevalancheProjectWorkerOpen({ ...subject, workspaceId, coordinatorConversationId: conversationId, conversationId: id, title: "Worker " + id })
  fixture.__workspace = setWorkspaceId
  return <TooltipProvider><div style={{ display: "grid", gridTemplateColumns: "280px minmax(0,1fr)", height: "100vh" }}><aside>Projects</aside>
    <CodevalancheStudioPaneWorkspace panes={panes} sidebarCollapsed={false} bar={<CodevalancheStudioPaneBar openKinds={panes.openKinds} badges={{ changedFileCount: null, terminalBusy: false, sideChatUnread: false }} onToggle={panes.toggle} />}>
      <div ref={composerHostRef} data-testid="coordinator-chat" style={{ display: "flex", minHeight: 0, flex: 1, flexDirection: "column" }}><Main /></div>
      <CodevalancheStudioPaneHost panes={panes} names={{ worker: worker.target?.title }} renderPane={(kind, chrome) => kind === "worker" && worker.target
        ? <CodevalancheStudioProjectWorkerPanel target={worker.target} controls={chrome.controls} composerDraftStorageSubject={subject} workspaces={[]} selectedWorkspace={{ id: workspaceId } as never} previewSession={null} workspaceModelPreference={null} intakeReport={null} latestWorkspaceSnapshotId={null} /> : <div data-testid="project-list"><p role="status">{worker.gone ? `Gone: ${worker.gone}` : ""}</p>{chrome.controls}</div>} />
    </CodevalancheStudioPaneWorkspace>
  </div></TooltipProvider>
}
createRoot(document.getElementById("root")!).render(<App />)
fixture.__ready = true
