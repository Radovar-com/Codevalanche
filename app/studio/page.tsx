import { headers } from "next/headers"
import { homedir } from "node:os"
import { after } from "next/server"
import { notFound, redirect } from "next/navigation"
import { readWorkspaceAgentLoopHistory } from "@/lib/codevalanche/workspace/workspaceAgentLoopHistory.ts"
import {
  buildWorkspaceConversationReport,
  buildWorkspacePromptPresets,
} from "@/lib/codevalanche/workspace/workspaceConversation.ts"
import { readWorkspaceStudioModelPreference } from "@/lib/codevalanche/workspace/workspaceStudioPreferences.ts"
import {
  listWorkspaceConversations,
  normalizeConversationId,
} from "@/lib/codevalanche/workspace/workspaceConversations.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import {
  getCodevalancheWorkspace,
  listCodevalancheWorkspaces,
} from "@/lib/codevalanche/workspace/workspaceStore.ts"
import { buildWorkspacePromptTemplateProjectIntake } from "@/lib/codevalanche/workspace/workspaceProjectIntake.ts"
import type { CodevalancheWorkspaceManifest } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import {
  buildCodevalancheStudioStartProvenance,
  hasCodevalancheStudioStartProvenance,
} from "./_components/start/codevalancheStudioStartProvenance"
import {
  resolveCodevalancheWorkspaceTenantContext,
  runWithCodevalancheWorkspaceTenantContext,
} from "@/lib/codevalanche/workspace/workspaceTenantContext.ts"
import { runWithCodevalancheWorkspaceReadMemo } from "@/lib/codevalanche/workspace/workspaceRequestReadMemo.ts"
import type { CodevalancheWorkspaceTenantContext } from "@/lib/codevalanche/workspace/workspaceTenantContext.ts"
import { CodevalancheStudioShell } from "./_components/CodevalancheStudioShell"
import {
  resolveCodevalancheStudioConversationRoute,
  resolveCodevalancheStudioWorkspaceRoute,
  type CodevalancheStudioMissingIdentity,
} from "./codevalancheStudioRouteResolution"
import { resolveCodevalancheSessionRestoreRoute } from "@/lib/codevalanche/recovery/sessionRestoreRoute.ts"
import {
  observeCodevalancheDesktopFirstStudioRender,
  startCodevalancheDesktopStudioSelectedPhaseClock,
  type CodevalancheDesktopStudioSelectedPhaseClock,
} from "@/lib/desktop/codevalancheDesktopStudioRenderTiming.ts"
import { getEnvironment } from "@/lib/config/environment.ts"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"

export const dynamic = "force-dynamic"

type StudioPageProps = {
  searchParams: Promise<{
    workspaceId?: string
    conversationId?: string
    path?: string
    tab?: string
    project?: string
    spec?: string
    projectScoped?: string
  }>
}

export default async function StudioDashboardPage({ searchParams }: StudioPageProps) {
  const [resolvedSearchParams, requestHeaders] = await Promise.all([
    searchParams,
    headers(),
  ])
  const tenantContext = resolveCodevalancheWorkspaceTenantContext(
    new Request("http://codevalanche.local/studio", { headers: new Headers(requestHeaders) }),
  )
  if (resolvedSearchParams.tab && !isSupportedStudioTab(resolvedSearchParams.tab)) {
    notFound()
  }
  const initialTab = normalizeStudioTab(resolvedSearchParams.tab)
  const projectContext = resolveProjectContext(resolvedSearchParams)
  // A draft opened from a project's "+" is already scoped to that project, so
  // the composer must not show the project selector (selector = top "New chat").
  const initialProjectScopedDraft = resolvedSearchParams.projectScoped === "1"

  // One render, one read per workspace fact: the manifest, the agent-loop
  // history and the activity ledger were each read two to three times by the
  // loaders below (page, conversation report, activity ledger). The memo scope
  // ends with this render, so nothing written by a later request can be
  // answered from it.
  return await runWithCodevalancheWorkspaceTenantContext(tenantContext, () => runWithCodevalancheWorkspaceReadMemo(async () => {
    const renderStartedAt = performance.now()
    // #167: the selected project's loaders, one by one, for the first line only.
    const selectedPhaseClock = startCodevalancheDesktopStudioSelectedPhaseClock()
    const workspaces = await listCodevalancheWorkspaces({ tenantContext })
    const listingMs = performance.now() - renderStartedAt
    // Reopening with no route lands on the last project and conversation, read
    // from the durable session record. Resolved here rather than redirected on
    // the client so a returning user does not watch a default workspace paint
    // and then get replaced. An explicit URL always wins.
    const restoreRoute = await resolveCodevalancheSessionRestoreRoute({
      requestedWorkspaceId: resolvedSearchParams.workspaceId,
      requestedConversationId: resolvedSearchParams.conversationId,
      // Profiles share the recovery root: another account's last session must
      // not become this one's landing page.
      tenantId: tenantContext.tenantId,
      // Without this the restore cannot tell a live project from a deleted one,
      // and a stale record opens "Project could not be found" instead of the
      // sidebar.
      knownWorkspaceIds: workspaces.map((workspace) => workspace.id),
      // The listing above answered, so an empty list is a real "no projects":
      // a stale pointer must not turn an empty registry into a redirect loop.
      knownWorkspaceIdsComplete: true,
    })
    const workspaceRoute = resolveCodevalancheStudioWorkspaceRoute({
      workspaces,
      requestedWorkspaceId: restoreRoute.workspaceId,
      projectContext,
    })
    const selectedWorkspaceResult = workspaceRoute.kind === "selected"
      ? await loadSelectedWorkspace({
        workspaceId: workspaceRoute.workspaceId,
        requestedConversationId: restoreRoute.conversationId,
        requestedPath: resolvedSearchParams.path,
        tenantContext,
        selectedPhaseClock,
      })
      : null
    const selectedWorkspace = selectedWorkspaceResult?.selected ?? null
    const loadedMs = performance.now() - renderStartedAt
    // Opt-in timing line for the two server phases of a Studio render (the
    // registry listing, then the selected workspace's loaders), so a slow
    // switch can be attributed without a profiler. Off unless asked for.
    if (getEnvironment().CODEVALANCHE_STUDIO_RENDER_TIMING === "1") {
      // eslint-disable-next-line no-console -- opt-in server timing line, enabled only by CODEVALANCHE_STUDIO_RENDER_TIMING=1
      console.info(JSON.stringify({
        event: "studio.render.timing",
        listingMs: Math.round(listingMs),
        selectedMs: Math.round(performance.now() - renderStartedAt - listingMs),
        workspaces: workspaces.length,
      }))
    }

    /**
     * A link to something that is gone lands the user in the app, not on a
     * plate about it.
     *
     * Removing a project leaves its id in the URL, in history and in whatever
     * the app last remembered, so the next visit asked for a workspace that no
     * longer resolves and got "Workspace could not be found" — a screen with
     * nothing on it to press, reached by deleting something on purpose. There
     * is nothing for the reader to do with that sentence.
     *
     * So drop the part that no longer exists and keep the rest: a missing
     * workspace redirects to a clean studio with no selection, a missing
     * conversation keeps the project it was in. Neither can loop — the target
     * carries no id that could be missing in turn.
     */
    if (workspaceRoute.kind === "missing") {
      redirect("/studio")
    }
    // The id comes from the ROUTE, not from `selected`: a missing conversation
    // resolves the workspace and then returns `selected: null`, so reading the
    // project out of the result would leave this branch permanently unreachable
    // and the dead plate exactly where it was.
    if (
      selectedWorkspaceResult?.missingIdentity?.kind === "conversation"
      && workspaceRoute.kind === "selected"
    ) {
      redirect(`/studio?workspaceId=${encodeURIComponent(workspaceRoute.workspaceId)}`)
    }

    const missingIdentity: CodevalancheStudioMissingIdentity | null =
      selectedWorkspaceResult?.missingIdentity ?? null
    // #167: the first Studio render of this process writes one `route answered`
    // line (`page/studio`), always: the listing and selected loaders, then the
    // render until the response closed. After the redirects, so a redirect does
    // not use it up; every later render costs one property read.
    observeCodevalancheDesktopFirstStudioRender({
      startedAtMs: renderStartedAt,
      listingMs,
      selectedMs: loadedMs - listingMs,
      selectedPhases: selectedPhaseClock.read(),
      workspaces: workspaces.length,
      selected: selectedWorkspace !== null,
      document: requestHeaders.get("sec-fetch-dest") === "document",
    }, { afterResponse: after })
    return (
      <CodevalancheStudioShell
        homeDirectory={homedir()}
        composerDraftStorageSubject={{
          tenantId: tenantContext.tenantId,
          userId: tenantContext.userId,
        }}
        selected={selectedWorkspace}
        missingIdentity={missingIdentity}
        workspaces={workspaces}
        initialTab={initialTab}
        initialTabRequested={Boolean(resolvedSearchParams.tab)}
        initialProjectScopedDraft={initialProjectScopedDraft}
        projectContext={projectContext}
      />
    )
  }))
}

async function buildStartProvenance(input: {
  workspace: CodevalancheWorkspaceManifest
  tenantContext: CodevalancheWorkspaceTenantContext
}) {
  try {
    return buildCodevalancheStudioStartProvenance({
      intake: buildWorkspacePromptTemplateProjectIntake({
        workspace: input.workspace,
        prompt: input.workspace.brief,
      }),
      intent: input.workspace.brief || "",
    })
  } catch {
    // Provenance is a read model. A project whose intake cannot be rebuilt still
    // opens; it simply shows no start card rather than a guessed one.
    return null
  }
}

function resolveProjectContext(input: {
  project?: string
  spec?: string
}): { projectId: string; specId: string | null } | null {
  const projectId = input.project?.trim()
  if (!projectId) {
    return null
  }
  const specId = input.spec?.trim()
  return {
    projectId,
    specId: specId || null,
  }
}

async function loadSelectedWorkspace(input: {
  workspaceId: string
  requestedConversationId?: string
  requestedPath?: string
  tenantContext: CodevalancheWorkspaceTenantContext
  /** #167: `time` hands each loader's promise back as it is, and is a no-op after the first line. */
  selectedPhaseClock: CodevalancheDesktopStudioSelectedPhaseClock
}) {
  const clock = input.selectedPhaseClock
  const workspace = await clock.time("workspace", getCodevalancheWorkspace(input.workspaceId, { tenantContext: input.tenantContext }))
  // Activity reporting is always on (owner decision 2026-08-17: one Activity
  // surface, no hidden flag); the report itself is already computed above.
  const activityLedgerEnabled = true
  // Annotate is the single always-on inspector experience (owner decision
  // 2026-08-17); the retired component inspector left with its subsystem.
  const previewInspectorEnabled = true
  /**
   * Archived rows are read here too (D38).
   *
   * The sidebar's Archived list links straight to its conversations. Listing
   * with archived excluded made every one of those links resolve as "missing",
   * and the page then redirected to the workspace with the id dropped — which
   * on screen read as "clicking an archived row closes the list". They are read
   * and kept separate: an archived conversation opens when it is asked for by
   * name, and can never be picked by the "just open something" fallback.
   */
  const allConversations = await clock.time("conversations", listWorkspaceConversations({
    workspaceId: workspace.id,
    tenantContext: input.tenantContext,
    archived: "include",
  }))
  const liveConversations = allConversations.filter((conversation) => !conversation.archived)
  const conversationRoute = resolveCodevalancheStudioConversationRoute({
    conversations: liveConversations,
    archivedConversations: allConversations.filter((conversation) => conversation.archived),
    requestedConversationId: input.requestedConversationId,
  })
  if (conversationRoute.kind === "missing") {
    return {
      selected: null,
      missingIdentity: {
        kind: "conversation",
        id: conversationRoute.requestedConversationId,
      } satisfies CodevalancheStudioMissingIdentity,
    }
  }
  const draftConversationSelected = conversationRoute.kind === "draft"
  const selectedConversationArchived = conversationRoute.kind === "archived"
  const selectedConversation = draftConversationSelected
    ? null
    : allConversations.find(
      (conversation) => conversation.id === conversationRoute.conversationId,
    ) ?? null
  // The list every downstream surface reads is the LIVE one, plus the archived
  // conversation the route opened — otherwise the chat header, which looks the
  // selection up by id and falls back to row 0, would name a different thread.
  const conversationSummaries = selectedConversationArchived && selectedConversation
    ? [...liveConversations, selectedConversation]
    : liveConversations
  /**
   * The main path is the conversation and what the composer needs to be usable
   * (Lot 3, step 2).
   *
   * Preview, the Activity ledger, the snapshot index and the durability status
   * are panels: nothing on the first screen of a conversation reads them, and
   * three of the four walk files whose size grows with the project's history.
   * They used to sit in this `Promise.all`, so the conversation could not paint
   * until the slowest of them answered. They are independent resources now,
   * fetched by the shell through `panelsRequestUrl` once the conversation is
   * on screen, and each keeps its own loading and error state.
   */
  const [
    conversationReport,
    loopHistory,
    studioModelPreference,
  ] = await Promise.all([
    // One async body, so the draft and the real report stay a union whatever order the checker meets them in.
    clock.time("report", (async () => draftConversationSelected
      ? {
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        templateId: workspace.templateId,
        readinessStatus: "warn" as const,
        entries: [],
        promptPresets: buildWorkspacePromptPresets(workspace.templateId),
        generatedAt: new Date().toISOString(),
      }
      : await buildWorkspaceConversationReport(workspace.id, selectedConversation?.id, {
        includeReadinessEntry: false,
      }))()),
    clock.time("loopHistory", draftConversationSelected
      ? Promise.resolve({ workspaceId: workspace.id, runs: [] })
      : readWorkspaceAgentLoopHistory({
        workspaceId: workspace.id,
        workspaceRoot: workspace.rootDir,
      })),
    clock.time("modelPreference", readWorkspaceStudioModelPreference(workspace)),
  ])
  const selectedConversationId = draftConversationSelected
    ? DRAFT_WORKSPACE_CONVERSATION_ID
    : selectedConversation?.id ?? DRAFT_WORKSPACE_CONVERSATION_ID
  const agentLoopHistory = loopHistory.runs
    .filter((run) => normalizeConversationId(run.conversationId) === selectedConversationId)
    .slice()
    .reverse()
  // The first conversation of a started project shows what it was started
  // from. Derived from the canonical intake, so it can only name evidence the
  // source contract holds.
  const startProvenance = draftConversationSelected && hasCodevalancheStudioStartProvenance(workspace)
    ? await clock.time("provenance", buildStartProvenance({ workspace, tenantContext: input.tenantContext }))
    : null

  return {
    selected: {
      workspace,
      tree: [],
      treeTruncated: false,
      filesRequestUrl: `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/studio-files", workspace.id)}${input.requestedPath ? `?path=${encodeURIComponent(input.requestedPath)}` : ""}`,
      selectedPath: null,
      // Only an explicit ?path= counts as the user opening a file; the tree's
      // default pick must not pre-empt the Files panel empty state.
      selectedPathRequested: Boolean(input.requestedPath?.trim()),
      selectedFileContent: null,
      selectedFileUnsupported: null,
      // The four panel resources below arrive through `panelsRequestUrl`. All
      // four are WORKSPACE-scoped, so the URL carries no conversation and a
      // switch inside one project does not ask for them again.
      panelsRequestUrl: codevalancheRoutePath("/api/codevalanche/workspaces/:param/studio-panels", workspace.id),
      previewSession: null,
      conversationReport,
      conversationSummaries,
      selectedConversationId,
      selectedConversationArchived,
      agentLoopHistory,
      latestReviewCompare: null,
      latestWorkspaceSnapshotId: null,
      latestReviewRunId: null,
      workspaceDurability: null,
      intakeReport: null,
      projectHasConversations: allConversations.length > 0,
      startProvenance,
      activityLedgerReport: null,
      activityLedgerEnabled,
      studioModelPreference,
      previewInspectorEnabled,
    },
    missingIdentity: null,
  }
}

function normalizeStudioTab(tab?: string): "preview" | "code" | "changes" {
  return tab === "code" ? "code" : tab === "changes" ? "changes" : "preview"
}

function isSupportedStudioTab(tab: string): tab is "preview" | "code" | "changes" {
  return tab === "preview" || tab === "code" || tab === "changes"
}
