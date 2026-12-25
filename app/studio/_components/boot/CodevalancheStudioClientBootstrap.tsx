"use client"

import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react"
import { notFound, useRouter, useSearchParams } from "next/navigation"
import { CodevalancheStudioBootstrapFlightContext } from "./CodevalancheStudioBootstrapFlightContext.tsx"
import { codevalancheHeldAsks } from "@/lib/client-runtime/codevalancheHeldAsks.ts"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { useCodevalancheStudioLocalization, type CodevalancheStudioMessage } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { Button } from "@/components/ui/button"
import { buildStudioConversationHref } from "../codevalancheStudioConversationData"
import { buildStudioNewTaskSelection } from "../containers/studioConversationResource.ts"
import { isDraftWorkspaceConversationId } from "../../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { CodevalancheStudioShell } from "../CodevalancheStudioShell"
import { useCodevalancheStudioBootHold } from "./CodevalancheStudioBootGate"
import { CodevalancheStudioBootLoading } from "./CodevalancheStudioBootLoading.tsx"
import {
  loadCodevalancheStudioBootstrap,
  type CodevalancheStudioBootstrapResult,
  type CodevalancheStudioBootstrapSubject,
} from "./loadCodevalancheStudioBootstrap.ts"
import {
  canCodevalancheStudioKeepMountedWorkspaceRoute,
  canCodevalancheStudioShowNewTaskUnread,
  canCodevalancheStudioUseMountedConversationRoute,
} from "./codevalancheStudioBootstrapRoute.ts"
import { CodevalancheStudioStaticNavigationProvider, useCodevalancheStudioStaticRefreshRevision } from "./CodevalancheStudioStaticNavigationProvider.tsx"
import { recoverStudioRead, isRetryableStudioBootstrapFailure, recordStudioBootstrapRetry, StudioReadFailure, STUDIO_BOOTSTRAP_RECOVERY } from "./codevalancheStudioReadRecovery.ts"
import { createCodevalancheStudioBootstrapAnswers } from "./codevalancheStudioBootstrapAnswers.ts"
import { describeCodevalancheStudioDeletedProject, forgetCodevalancheStudioMissingWorkspace, wasCodevalancheStudioWorkspaceRemoved } from "../codevalancheStudioProjectTabsStore.ts"
import { showCodevalancheStudioHomeBoard } from "../codevalancheStudioHomeBoardsStore.ts"
import { useCodevalancheStudioVisibleWorkspaces } from "../codevalancheStudioRemovedWorkspaces.ts"
import type { PrepareVisibleRead } from "./codevalancheStudioVisibleRead.ts"

class MissingBootstrapSelection extends Error {
  readonly result: Extract<CodevalancheStudioBootstrapResult, { kind: "ready" }>
  constructor(result: Extract<CodevalancheStudioBootstrapResult, { kind: "ready" }>) {
    super("studio_bootstrap_selection_missing")
    this.result = result
  }
}

/** The static route shares the renderer's existing verified session lifecycle. */
export function CodevalancheStudioClientBootstrap({ parallelReads = false }: { parallelReads?: boolean } = {}) {
  const searchParams = useSearchParams()
  const { session, authorized, sessionGeneration, isLoading } = useCodevalancheSession()
  const search = searchParams.toString()
  const subject = session
    ? { tenantId: session.tenantId, userId: session.userId }
    : null
  // Account changes discard every mounted store before passive IO cleanup.
  const identity = JSON.stringify([sessionGeneration, subject?.tenantId, subject?.userId])
  return <StudioBootstrapSelection key={identity} search={search} subject={subject} authorized={authorized} restoring={isLoading} parallelReads={parallelReads} sessionGeneration={sessionGeneration} />
}

/** Public entry used by the separately exported desktop /studio page. */
export const CodevalancheStaticStudioPage = CodevalancheStudioClientBootstrap

/** The route names a project deleted in this window: nothing to wait for. */
const NO_WORKSPACES: Extract<CodevalancheStudioBootstrapResult, { kind: "ready" }>["props"]["workspaces"] = []

function isDeletedProject(error: MissingBootstrapSelection) {
  const missing = error.result.props.missingIdentity
  return missing?.kind === "workspace" && wasCodevalancheStudioWorkspaceRemoved(missing.id)
}

/** The shell already shows a conversation for exactly this route. */
function showsRoute(shown: { search: string; result: CodevalancheStudioBootstrapResult } | null, search: string) {
  return shown?.search === search && shown.result.kind === "ready" && shown.result.props.selected !== null
}

function StudioBootstrapSelection(input: { search: string; subject: CodevalancheStudioBootstrapSubject | null; authorized: boolean; restoring?: boolean; parallelReads: boolean; sessionGeneration: number }) {
  const bootstrapFlight = useContext(CodevalancheStudioBootstrapFlightContext)
  // Registered in a layout effect, before any asynchronous read starts.
  const releaseBoot = useCodevalancheStudioBootHold("studio-client-bootstrap", "essential")
  const router = useRouter()
  const { t: studioT } = useCodevalancheStudioLocalization()
  const refreshRevision = useCodevalancheStudioStaticRefreshRevision()
  const [resolved, setResolved] = useState<{
    search: string
    attempt: number
    refreshRevision: number
    result: CodevalancheStudioBootstrapResult
    /** Why the window came here by itself: the project it was in was deleted. */
    notice?: CodevalancheStudioMessage | null
  } | null>(null)
  const [failure, setFailure] = useState<{ search: string; error: unknown } | null>(null)
  const [retrySearch, setRetrySearch] = useState<string | null>(null)
  const failed = failure?.search === input.search && !input.restoring
  const [attempt, setAttempt] = useState(0)
  const tenantId = input.subject?.tenantId
  const userId = input.subject?.userId
  const result = resolved?.result
  // Bug 9 (5 Dec 2026): a project deleted in this or another window leaves the props already shown.
  const workspaces = useCodevalancheStudioVisibleWorkspaces(result?.kind === "ready" ? result.props.workspaces : NO_WORKSPACES)
  // The verified empty shell owns no project or stream. Keep its visible
  // surface during automatic Tasks selection; identity changes still key and
  // retire this entire selector before another account can publish anything.
  const keepEmptyShell = result?.kind === "ready" && result.props.selected === null && !result.props.missingIdentity
  // The mounted shell shows New task, or its own cover, while this read is asked
  // again. A second cover here would take the keys from a box already in use.
  const retrying = retrySearch === input.search && !input.restoring && !(result?.kind === "ready" && canCodevalancheStudioShowNewTaskUnread({
    search: input.search, selected: result.props.selected,
  }))
  const keepShell = resolved !== null && result?.kind === "ready" && (
    resolved.search === input.search || keepEmptyShell || canCodevalancheStudioKeepMountedWorkspaceRoute({
      loadedSearch: resolved.search,
      search: input.search,
      selected: result.props.selected,
    })
  )
  // Another project's props are on their way: the shell stays on screen and
  // takes them mounted, as it does on the server route. Unmounting it here
  // blanked the window and re-read every panel on each project switch. The
  // shell covers its old conversation itself (routePending); the sidebar and
  // tabs stay usable, so a second click is never swallowed by a frozen window.
  const holdShell = !keepShell && resolved !== null && result?.kind === "ready" && result.props.selected !== null
  const shellOwnsRoute = resolved !== null && result?.kind === "ready" && (
    resolved.search === input.search || canCodevalancheStudioUseMountedConversationRoute({
      loadedSearch: resolved.search,
      search: input.search,
      selected: result.props.selected,
    })
  )
  // A live conversation switch is already served by the shell's existing
  // resource/cache and Back/Forward handling. Refresh deliberately bypasses it.
  const requestSearch = shellOwnsRoute && resolved?.attempt === attempt && resolved?.refreshRevision === refreshRevision ? null : input.search
  // What the shell shows right now, read by a refresh that fails (below).
  const shownRef = useRef(resolved)
  useEffect(() => { shownRef.current = resolved }, [resolved])
  /** Waits for the page the window goes to; the first one that lands takes it. */
  const noticeRef = useRef<CodevalancheStudioMessage | null>(null)
  // Live grading of 1.1.69.7: a new project stayed under "Loading project chats..." for about 60 s. The
  // held shell is still the previous project's: its settling runs and its coordinator poll ask for a refresh
  // every few seconds, and each one restarted the read of the route it is waiting for, so a read slower
  // than that gap never landed. While held, the read in flight is already the fresh one: a refresh keeps it.
  const holdingRef = useRef(false)
  holdingRef.current = holdShell && !failed && !retrying
  const refresh = useCallback(() => {
    if (holdingRef.current) return
    setFailure(null)
    setAttempt(previous => previous + 1)
  }, [])

  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const scope = useRef({ search: input.search, authorized: input.authorized, navigation: 0, authorization: 0, resolved })
  useLayoutEffect(() => {
    const previous = scope.current
    scope.current = {
      search: input.search,
      authorized: input.authorized,
      navigation: previous.navigation + Number(previous.search !== input.search),
      authorization: previous.authorization + Number(previous.authorized !== input.authorized),
      resolved,
    }
  }, [input.search, input.authorized, resolved])
  const listChanges = useRef(0)
  useLayoutEffect(() => {
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{
        conversation?: { id: string; workspaceId: string }
        confirmedVisibleRead?: boolean
        remoteWorkspaceId?: string
      }>).detail
      const { search, resolved } = scope.current
      const selection = resolved?.result.kind === "ready" ? resolved.result.props.selected : null
      const workspaceId = detail?.remoteWorkspaceId ?? detail?.conversation?.workspaceId
      if (workspaceId && workspaceId !== selection?.workspace.id) return
      const conversationId = new URLSearchParams(search).get("conversationId") ?? selection?.selectedConversationId
      if (detail?.confirmedVisibleRead && detail.conversation?.id === conversationId) return
      listChanges.current++
    }
    window.addEventListener("codevalanche-conversations-changed", changed)
    return () => window.removeEventListener("codevalanche-conversations-changed", changed)
  }, [])

  // A queryless launch belongs to the saved session. Once another project
  // autosaves, Back would read that newer pointer and reopen the destination.
  // Pin just the departing history entry, never the launch or a Files visit.
  const preserveLaunch = useCallback((href: string) => {
    const { authorized, search, resolved } = scope.current
    if (!authorized || search || resolved?.search !== "" || resolved.result.kind !== "ready") return
    const selected = resolved.result.props.selected
    if (!selected || isDraftWorkspaceConversationId(selected.selectedConversationId)
      || wasCodevalancheStudioWorkspaceRemoved(selected.workspace.id)) return
    const current = window.location
    if (current.pathname !== "/studio" || current.search || current.hash) return
    try {
      const target = new URL(href, current.href)
      const workspaceId = target.searchParams.get("workspaceId")?.trim()
      if (target.origin !== current.origin || target.pathname !== current.pathname || target.hash || target.username || target.password
        || !workspaceId || workspaceId === selected.workspace.id || !target.searchParams.get("conversationId")?.trim()
        || target.searchParams.has("path")) return
      window.history.replaceState(window.history.state, "", buildStudioConversationHref(selected.workspace.id, selected.selectedConversationId))
    } catch {
      // A refused history write must not block opening the requested project:
      // the departing entry simply stays unpinned.
      return
    }
  }, [])

  const prepareVisibleRead = useCallback<PrepareVisibleRead>((workspaceId, conversationId) => {
    const origin = scope.current
    const change = listChanges.current
    const answer = origin.resolved?.result
    const list = answer?.kind === "ready" && answer.conversationList?.workspaceId === workspaceId
      && answer.conversationList.conversations.some(row => row.id === conversationId) ? answer.conversationList : undefined
    return {
      revision: origin.authorized ? list?.revision : undefined,
      refresh(confirmation) {
        const current = scope.current
        if (!mounted.current || current.navigation !== origin.navigation) return
        if (!list || !confirmation || !current.authorized || current.authorization !== origin.authorization
          || current.resolved !== origin.resolved || change !== listChanges.current) {
          refresh()
          return
        }
        // The receipt binds this one saved row to the list revision sent in
        // the PATCH. Apply just that metadata to the mounted bootstrap.
        const replace = (row: typeof confirmation.conversation) => row.id === conversationId ? confirmation.conversation : row
        setResolved(previous => {
          if (previous !== origin.resolved || previous?.result.kind !== "ready") return previous
          const { result } = previous
          const { selected } = result.props
          if (selected?.workspace.id !== workspaceId) return previous
          return {
            ...previous,
            result: {
              ...result,
              conversationList: { ...list, revision: confirmation.revision, conversations: list.conversations.map(replace) },
              props: { ...result.props, selected: { ...selected, conversationSummaries: selected.conversationSummaries.map(replace) } },
            },
          }
        })
      },
    }
  }, [refresh])

  useEffect(() => {
    if (!tenantId || !userId) {
      releaseBoot()
      return
    }
    // Temporary verification failure suspends IO; the committed identity and
    // its mounted stream owner survive until the shared session generation
    // changes. Existing reads are aborted by this effect's cleanup.
    if (!input.authorized) return
    if (requestSearch === null) return
    const controller = new AbortController()
    let active = true
    setFailure(null)
    setRetrySearch(null)
    // A retry below asks again only for the reads that did not answer. On the
    // desktop path the flight's primed read was the first attempt, and it read
    // through the flight's memo for this identity and route: use the same one.
    const flight = input.parallelReads ? bootstrapFlight : null
    const identity = {
      searchParams: new URLSearchParams(requestSearch),
      subject: { tenantId, userId },
      sessionGeneration: input.sessionGeneration,
    }
    const answers = flight ? flight.answers(identity) : createCodevalancheStudioBootstrapAnswers()
    const bootstrapInput = {
      ...identity,
      signal: controller.signal,
      parallelReads: input.parallelReads,
      fetcher: answers.read,
      shownWorkspaceId: shownRef.current?.result.kind === "ready" ? shownRef.current.result.props.selected?.workspace.id : undefined,
    }
    const load = flight ? flight.load : loadCodevalancheStudioBootstrap
    // A draft becoming a real thread can queue behind two sends, two live
    // streams and both browser polls. Yield only the polls, per read attempt.
    const openingConversation = shownRef.current !== null && shownRef.current.search !== requestSearch
      && Boolean(identity.searchParams.get("conversationId")?.trim())
    // A project the registry does not know keeps its short wait (four tries
    // over about 5 s), so an old link still goes Home promptly.
    let missingTries = 0
    void recoverStudioRead(async signal => {
      const read = () => load({ ...bootstrapInput, signal })
      const answer = await (openingConversation ? codevalancheHeldAsks.urgent(read, signal) : read())
      if (answer.kind === "ready" && answer.props.missingIdentity && !answer.permanentlyDeleted && !answer.folderGone) {
        // A registry that had not caught up is asked again, not remembered.
        answers.clear()
        throw new MissingBootstrapSelection(answer)
      }
      return answer
    }, { signal: controller.signal,
      // A project made a moment ago, or a backend still starting, may still be
      // settling: ask again for a while before showing "could not be loaded".
      delays: STUDIO_BOOTSTRAP_RECOVERY.delays,
      budgetMs: STUDIO_BOOTSTRAP_RECOVERY.budgetMs,
      shouldRetry: error => error instanceof MissingBootstrapSelection
        ? !isDeletedProject(error) && ++missingTries <= 4
        : isRetryableStudioBootstrapFailure(error),
      stopBeforeRetry: error => error instanceof MissingBootstrapSelection ? error.result.deletionConfirmed : undefined,
      onRetry: error => {
        recordStudioBootstrapRetry(error)
        if (active && !controller.signal.aborted && !showsRoute(shownRef.current, requestSearch)) setRetrySearch(requestSearch)
      },
    }).finally(() => answers.forget()).then((answer) => {
      if (!active || controller.signal.aborted) return
      setFailure(null)
      setRetrySearch(null)
      // The saved session named the project on screen; the loader left it out because another window deleted it.
      const left = shownRef.current?.search === requestSearch && shownRef.current.result.kind === "ready" ? shownRef.current.result.props : null
      if (left?.selected && answer.kind === "ready" && answer.props.selected?.workspace.id !== left.selected.workspace.id) {
        noticeRef.current ??= describeCodevalancheStudioDeletedProject({ workspaceId: left.selected.workspace.id, notFound: false, shown: left.workspaces })
      }
      setResolved({ search: requestSearch, attempt, refreshRevision, result: answer, notice: noticeRef.current })
      noticeRef.current = null
      if (answer.kind === "redirect") router.replace(answer.href)
    }).catch((error: unknown) => {
      if (!active || controller.signal.aborted) return
      setRetrySearch(null)
      if (error instanceof MissingBootstrapSelection) {
        // ui-1145 (owner, 9 Nov 2026): a project that no longer exists (deleted
        // here, or an old link) goes Home instead of "This project could not
        // be found". A missing conversation still says so in its project.
        const missing = error.result.props.missingIdentity
        if (missing?.kind === "workspace") {
          const shown = shownRef.current?.result
          noticeRef.current ??= describeCodevalancheStudioDeletedProject({
            workspaceId: missing.id, notFound: error.result.projectNotFound === true, shown: shown?.kind === "ready" ? shown.props.workspaces : [],
          })
        }
        if (missing?.kind === "workspace" && !new URLSearchParams(requestSearch).get("workspaceId")?.trim()) {
          // 23 Nov 2026: the saved session named it, not the link. Home would ask
          // for the same saved project again (a blank window on every start), so
          // the window forgets it and opens without it.
          forgetCodevalancheStudioMissingWorkspace(missing.id)
          setAttempt(previous => previous + 1)
        } else if (missing?.kind === "workspace") router.replace("/studio")
        else setResolved({ search: requestSearch, attempt, refreshRevision, result: error.result })
        return
      }
      // A refresh of the conversation already on screen (the Coordinator
      // starting a goal asks for one) that the server fails keeps that screen
      // (sign-in refusals and unexpected errors still show recovery): covering a
      // working conversation with "could not be loaded" lost the person's
      // place for a read the shell's own live updates already cover.
      const shown = shownRef.current
      if (shown && showsRoute(shown, requestSearch) && error instanceof StudioReadFailure && ![401, 403].includes(error.status)) {
        setResolved({ ...shown, attempt, refreshRevision })
        return
      }
      // New task in the project on screen is empty by definition: a read that
      // failed takes neither the page nor the words already typed in it.
      const selected = shown?.result.kind === "ready" ? shown.result.props.selected : null
      if (shown?.result.kind === "ready" && selected && error instanceof StudioReadFailure && ![401, 403].includes(error.status)
        && canCodevalancheStudioShowNewTaskUnread({ search: requestSearch, selected })) {
        setResolved({ search: requestSearch, attempt, refreshRevision,
          result: { ...shown.result, props: { ...shown.result.props, selected: buildStudioNewTaskSelection(selected), projectContext: null,
            initialProjectScopedDraft: new URLSearchParams(requestSearch).get("projectScoped") === "1" } } })
        return
      }
      setFailure({ search: requestSearch, error })
    })
    return () => {
      active = false
      controller.abort()
      answers.forget()
    }
  }, [attempt, bootstrapFlight, input.authorized, input.parallelReads, input.sessionGeneration, refreshRevision, requestSearch, releaseBoot, router, tenantId, userId])

  // This commit contains the real shell, whose own holds have now registered.
  // A failure also settles the gate so the existing recovery copy is visible;
  // a retry settles it onto the same loading picture (CodevalancheStudioBootLoading).
  useEffect(() => {
    if (failed || retrying || (result && (!input.parallelReads || result.kind !== "redirect"))) releaseBoot()
  }, [failed, retrying, input.parallelReads, releaseBoot, result])

  if (result?.kind === "not-found" && resolved?.search === input.search) return notFound()
  // A project that cannot be read must not lock the window: the others stay one click away.
  const failedProject = failure?.error instanceof StudioReadFailure && ![401, 403].includes(failure.error.status) ? failure.error.workspaceId : undefined
  const openWithoutProject = (workspaceId: string) => {
    forgetCodevalancheStudioMissingWorkspace(workspaceId)
    showCodevalancheStudioHomeBoard("projects")
    const shown = holdShell ? resolved?.search : ""
    if (input.search) router.replace(shown ? `/studio?${shown}` : "/studio")
    else refresh()
  }
  // 26 Nov 2026 (owner, 1.1.75.1): the retry used to print "retrying" over
  // "Loading..." in raw type for the ~20 s a slow start takes. A retry is still
  // loading, so it shows the loading picture; only a read that really failed
  // shows the failure and Try again.
  const failureContent = failed ? (
      <main data-codevalanche-window-cover="" className="flex h-full items-center justify-center p-6">
        <section role="alert" className="max-w-xl space-y-4">
          <h1 className="text-xl font-semibold">{studioT("studio.remaining.error")}</h1>
          <p>{studioT(failure?.error instanceof StudioReadFailure && [401, 403].includes(failure.error.status)
            ? "studio.bootstrap.accessFailed" : "studio.bootstrap.readFailed")}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="native" size="unstyled" type="button" className="rounded-md border px-4 py-2" onClick={refresh}>
              {studioT("studio.core.tryAgain")}
            </Button>
            {failedProject ? (
              <Button variant="native" size="unstyled" type="button" className="rounded-cv-control border px-4 py-2" onClick={() => openWithoutProject(failedProject)}>
                {studioT("studio.boards.projects")}
              </Button>
            ) : null}
          </div>
        </section>
      </main>
    ) : null
  if ((keepShell || holdShell) && result?.kind === "ready") {
    return (
      <CodevalancheStudioStaticNavigationProvider onRefresh={refresh} beforePush={preserveLaunch} prepareVisibleRead={prepareVisibleRead} fenceUnmountedPush>
        <div className="relative h-full min-h-0">
          <div className="h-full" inert={failed || retrying || undefined} aria-hidden={failed || retrying || undefined} aria-busy={holdShell || undefined}>
            <CodevalancheStudioShell {...result.props} workspaces={workspaces} routePending={holdShell} arrivalNotice={resolved.notice} />
          </div>
          {failureContent ? <div className="absolute inset-0 z-50 bg-[var(--cv-bg)]">{failureContent}</div>
            : retrying ? <div className="absolute inset-0 z-50"><CodevalancheStudioBootLoading label={studioT("studio.core.loading")} /></div> : null}
        </div>
      </CodevalancheStudioStaticNavigationProvider>
    )
  }
  if (failureContent) return failureContent
  // Nothing mounted yet: the whole window waits, on the boot gate's own
  // picture. A retry follows the gate's fade at once; a first read the gate
  // no longer covers (a route change) waits a moment before it shows.
  return <CodevalancheStudioBootLoading label={studioT("studio.core.loading")} window delayed={!retrying} />
}
