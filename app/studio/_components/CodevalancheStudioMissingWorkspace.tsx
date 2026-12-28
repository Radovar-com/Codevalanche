"use client"

import { Input } from "@/components/ui/input"
import { isCodevalancheKeyboardCompositionActive } from "@/lib/ui/keyboard-surface-context.ts"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { ArrowUp, FolderOpen, GitHubBrand, Plus, Terminal } from "@/components/ui/icons"
import { useEffect, useId, useRef, useState } from "react"
import { useCodevalancheWelcomeScreenSettledAway } from "@/lib/codevalanche/session/codevalancheWelcomeScreenVisibility"
import { useCodevalancheStudioFirstSurfaceReadiness } from "./boot/CodevalancheStudioFirstSurfaceReadiness"
import { reportCodevalancheStudioReady, startScreenProvesStudio } from "./codevalancheStudioPageHeartbeatModel.ts"
import { CodevalancheStudioMissingFolder } from "./CodevalancheStudioMissingFolder"
import type { CodevalancheStudioMissingIdentity } from "../codevalancheStudioRouteResolution"
import {
  describeCodevalancheStudioStartHarness,
  type CodevalancheStudioStartHarnessSelection,
} from "./codevalancheStudioStartHarnessModel"
import {
  isCodevalancheStudioStartScreenInUse,
  type CodevalancheStudioStartScreenField,
} from "./codevalancheStudioStartScreenUse"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { useCodevalancheStudioLocalization, type CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioDisplayMessageText, isCodevalancheStudioDeletedProjectNotice } from "./CodevalancheStudioFailureText" // #191

/**
 * The first thing Codevalanche shows when nothing is open.
 *
 * It used to be an empty "No project open" plate whose only exit was picking a
 * folder, which put a filesystem decision in front of the very first question a
 * user wants to ask. The composer leads now: type, send, and the request runs as
 * a standalone task. Choosing a project is an option beside it, not a gate in
 * front of it.
 *
 * A standalone task is still a real workspace — Codevalanche creates one in its own
 * managed storage instead of asking for a folder — so the run contract the
 * engine enforces (`workspaceId` is required) is untouched. What changed is who
 * is made to decide, and when.
*
 * The composer also names the harness the first message would run through,
 * taken from the runtime inventory rather than from a default. When nothing on
 * this computer can run it, the composer says so in words that are true on
 * every platform, and sending opens the connect flow — it never accepts a
 * message it has nothing to run.
 *
 * What the person types stays here while they type (R3 F7): the screen reports
 * whether it is in use, and the shell does not swap it for the Tasks home while
 * it is (`codevalancheStudioStartScreenUse.ts`).
 */
export function CodevalancheStudioMissingWorkspace(input: {
  missingIdentity: CodevalancheStudioMissingIdentity | null
  /** What the list knows about the project whose folder is missing. */
  missingProject?: { readonly name: string; readonly rootDir: string } | null
  routePending?: boolean
  isOpeningFolder: boolean
  isImportingGithub: boolean
  isStartingTask: boolean
  openFolderError: CodevalancheStudioDisplayMessage | null
  /**
   * The folder picker — the SAME action as the sidebar's "New project" (R3-14,
   * lane B4). There used to be a second button here, "Open folder", for this,
   * while "New project" made a folder-less project named "New project".
   */
  onNewProject: () => void
  /** Receives the RAW text the user typed, never a trimmed copy. */
  onStartTask: (prompt: string) => Promise<void>
  onImportGithub: (source: string) => Promise<void>
  harness: CodevalancheStudioStartHarnessSelection
  onConnectHarness: () => void
  /**
   * True while a text box here holds text or has focus, false otherwise and
   * once this screen unmounts. The shell keeps the start screen up while it is
   * true instead of redirecting into the Tasks home (R3 F7).
   */
  onInUseChange?: (inUse: boolean) => void
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const [prompt, setPrompt] = useState("")
  const [githubSource, setGithubSource] = useState("")
  const [isGithubOpen, setIsGithubOpen] = useState(false)
  const [focusedField, setFocusedField] = useState<CodevalancheStudioStartScreenField | null>(null)
  const githubDisclosureId = `codevalanche-github-project-import-${useId()}`
  const githubSourceId = `${githubDisclosureId}-source`
  const githubToggleRef = useRef<HTMLButtonElement>(null)
  const inUse = isCodevalancheStudioStartScreenInUse({ prompt, githubSource, focusedField })
  const startRoot = useRef<HTMLDivElement>(null)
  const firstSurface = useCodevalancheStudioFirstSurfaceReadiness()
  const welcomeSettledAway = useCodevalancheWelcomeScreenSettledAway()
  useEffect(() => {
    if (!startScreenProvesStudio({
      missingIdentity: !!input.missingIdentity, startScreenInUse: inUse, welcomeSettledAway,
      surfaceUsable: firstSurface.identityAdmitted && firstSurface.revealed && firstSurface.interactive && !input.routePending
        && !!startRoot.current && !startRoot.current.closest("[inert]"),
    })) return
    void reportCodevalancheStudioReady()
  }, [firstSurface, inUse, input.missingIdentity, input.routePending, welcomeSettledAway])
  const onInUseChange = input.onInUseChange
  useEffect(() => {
    onInUseChange?.(inUse)
  }, [inUse, onInUseChange])
  // Leaving the screen (Send navigated, a project opened) is never "still in
  // use": a stale true would keep a later start screen from giving way.
  useEffect(() => {
    if (!onInUseChange) return
    return () => onInUseChange(false)
  }, [onInUseChange])
  const releaseFocus = (field: CodevalancheStudioStartScreenField) =>
    setFocusedField((current) => (current === field ? null : current))

  if (input.missingIdentity?.kind === "workspace" && input.missingIdentity.folderProblem) {
    return <CodevalancheStudioMissingFolder key={input.missingIdentity.id} problem={input.missingIdentity.folderProblem} workspaceId={input.missingIdentity.id} project={input.missingProject ?? null} />
  }
  if (input.missingIdentity) {
    const isWorkspace = input.missingIdentity.kind === "workspace"
    return (
      <div className="grid h-full min-h-0 place-items-center bg-[var(--codevalanche-studio-app-bg)] px-6 text-center">
        <div className="max-w-md">
          <div className="mx-auto grid h-[var(--cv-control-md)] w-9 place-items-center rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--cv-fg-muted)]">
            <FolderOpen className="size-[var(--cv-icon)]" />
          </div>
          <p className="mt-3 text-platform-label font-medium text-[var(--codevalanche-neutral-900)]">
            {isWorkspace ? studioT("studio.start.missingProjectTitle") : studioT("studio.start.missingConversationTitle")}
          </p>
          <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
            {isWorkspace ? studioT("studio.start.missingProjectBody") : studioT("studio.start.missingConversationBody")}
          </p>
        </div>
      </div>
    )
  }

  const notice = isCodevalancheStudioDeletedProjectNotice(input.openFolderError)
  const harness = describeCodevalancheStudioStartHarness(input.harness, studioT)
  // A trimmed copy answers ONE question - is there anything to send - and is
  // never what gets sent. The first prompt used to be forwarded trimmed, which
  // quietly ate the indentation and trailing newline of a pasted stack trace.
  const canSend = prompt.trim().length > 0 && !input.isStartingTask
  const setupRequired = input.harness.state === "none"

  /**
   * A message with no harness behind it opens the connect flow instead of
   * starting a run that has nothing to execute it. The button stays live so
   * the dead end is reachable and explains itself, rather than being a
   * disabled control with no account of why.
   */
  async function submitTask() {
    if (!canSend) return
    if (!harness.canSend) {
      input.onConnectHarness()
      return
    }
    await input.onStartTask(prompt)
  }

  return (
    <div ref={startRoot} className="grid h-full min-h-0 place-items-center bg-[var(--codevalanche-studio-app-bg)] px-6">
      <div className="min-w-0 w-full max-w-2xl">
        <h1 className="text-center text-platform-title font-semibold text-[var(--codevalanche-neutral-900)]">
          {studioT("studio.start.heading")}
        </h1>
        <p className="mt-2 text-center text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT("studio.start.subheading")}
        </p>

        <form
          data-testid="codevalanche-start-task-form"
          className="mt-6"
          onSubmit={(event) => {
            event.preventDefault()
            void submitTask()
          }}
        >
          <div className="rounded-2xl border border-[var(--cv-border)] bg-[var(--cv-surface)] p-3 focus-within:border-[var(--cv-border-strong)]">
            <Textarea
              data-testid="codevalanche-start-task-prompt"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              onFocus={() => setFocusedField("prompt")}
              onBlur={() => releaseFocus("prompt")}
              onKeyDown={(event) => {
                // Enter sends; Shift+Enter is a newline. Same rule as the chat composer.
                if (event.key === "Enter" && !event.shiftKey && !isCodevalancheKeyboardCompositionActive(event)) {
                  event.preventDefault()
                  void submitTask()
                }
              }}
              rows={3}
              disabled={input.isStartingTask}
              placeholder={studioT("studio.start.promptPlaceholder")}
              aria-label={studioT("studio.start.promptPlaceholder")}
              className={`field-sizing-fixed inline-block min-h-0 w-full resize-none rounded-none border-0 bg-transparent px-1 py-1 text-platform-body text-[var(--codevalanche-neutral-900)] outline-none placeholder:text-[var(--cv-fg-muted)] disabled:bg-transparent disabled:text-[var(--codevalanche-neutral-900)] disabled:opacity-60 ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <Button
                variant="unstyled"
                size="unstyled"
                type="button"
                data-testid="codevalanche-start-harness-picker"
                onClick={input.onConnectHarness}
                disabled={input.harness.state === "unknown"}
                aria-label={harness.canSend
                  ? studioT("studio.start.agentReadyLabel", { agent: harness.label })
                  : studioT("studio.start.agentMissingLabel", { agent: harness.label })}
                className={[
                  "inline-flex h-[var(--cv-control-sm)] min-w-0 shrink items-center justify-start gap-2 rounded-[var(--cv-radius-control)] px-2 text-platform-caption transition-colors",
                  "ui-hover-surface disabled:cursor-default disabled:hover:bg-transparent",
                  harness.canSend
                    ? "text-[var(--cv-fg-muted)]"
                    : "text-[var(--codevalanche-neutral-900)]",
                ].join(" ")}
              >
                <Terminal className="size-[var(--cv-icon)] shrink-0" />
                <span className="truncate">{harness.label}</span>
              </Button>
              <Button
                variant="unstyled"
                size="unstyled"
                type={setupRequired ? "button" : "submit"}
                onClick={setupRequired ? input.onConnectHarness : undefined}
                data-testid="codevalanche-start-task-send"
                aria-label={setupRequired ? undefined : studioT("studio.start.startTask")}
                disabled={setupRequired ? input.isStartingTask : !canSend || !harness.canSend}
                className={`inline-flex shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] text-[var(--codevalanche-neutral-50)] transition-opacity hover:opacity-90 disabled:opacity-40 ${!setupRequired
                  ? "h-8 w-8"
                  : "min-h-8 max-w-[var(--cv-size-missing-project-action-max-w)] whitespace-normal px-3 py-1 text-platform-caption font-medium [overflow-wrap:anywhere]"}`}
              >
                {!setupRequired ? <ArrowUp className="size-[var(--cv-icon)]" /> : studioT("studio.onboarding.models.action.openSettings")}
              </Button>
            </div>
          </div>
        </form>

        {harness.detail ? (
          <p
            data-testid="codevalanche-start-harness-detail"
            className="mt-2 px-1 text-platform-caption text-[var(--cv-fg-muted)]"
          >
            {harness.detail}
          </p>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="codevalanche-start-new-project"
            disabled={input.isOpeningFolder}
            onClick={input.onNewProject}
            title={studioT("studio.start.newProjectHint")}
            className="inline-flex h-[var(--cv-control-md)] items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] px-3 text-platform-caption font-medium text-[var(--codevalanche-neutral-900)] transition-colors ui-hover-surface disabled:cursor-wait disabled:opacity-60"
          >
            <Plus className="size-[var(--cv-icon)]" />
            {input.isOpeningFolder ? studioT("studio.start.opening") : studioT("studio.core.newProject")}
          </Button>
          <Button
            ref={githubToggleRef}
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="codevalanche-start-github-toggle"
            aria-controls={githubDisclosureId}
            aria-expanded={isGithubOpen}
            onClick={() => setIsGithubOpen((open) => !open)}
            className="inline-flex h-[var(--cv-control-md)] items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] px-3 text-platform-caption font-medium text-[var(--codevalanche-neutral-900)] transition-colors ui-hover-surface"
          >
            <GitHubBrand className="size-[var(--cv-icon)]" />
            {studioT("studio.start.cloneFromGithub")}
          </Button>
        </div>

        {isGithubOpen ? (
          <form
            id={githubDisclosureId}
            data-testid="codevalanche-github-project-import"
            className="cv-surface-enter mx-auto mt-3 flex max-w-md items-center gap-2"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return
              event.preventDefault()
              event.stopPropagation()
              setIsGithubOpen(false)
              releaseFocus("github")
              githubToggleRef.current?.focus()
            }}
            onSubmit={(event) => {
              event.preventDefault()
              void input.onImportGithub(githubSource)
            }}
          >
            <label className="sr-only" htmlFor={githubSourceId}>{studioT("studio.start.githubRepository")}</label>
            <Input
              id={githubSourceId}
              data-testid="codevalanche-github-project-source"
              value={githubSource}
              onChange={(event) => setGithubSource(event.target.value)}
              onFocus={() => setFocusedField("github")}
              onBlur={() => releaseFocus("github")}
              placeholder={studioT("studio.start.githubPlaceholder")}
              disabled={input.isImportingGithub}
              className="h-[var(--cv-control-md)] flex-1 text-platform-caption"
            />
            <Button
              variant="unstyled"
              size="unstyled"
              type="submit"
              disabled={input.isImportingGithub || !githubSource.trim()}
              className="inline-flex h-[var(--cv-control-md)] items-center justify-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] px-3 text-platform-caption font-medium text-[var(--codevalanche-neutral-900)] transition-colors ui-hover-surface disabled:cursor-wait disabled:opacity-60"
            >
              {input.isImportingGithub ? studioT("studio.start.cloning") : studioT("studio.start.clone")}
            </Button>
          </form>
        ) : null}

        {input.openFolderError ? (
          <div role={notice ? "status" : "alert"} className={`mt-4 break-words text-center text-platform-caption ${notice ? "text-[var(--cv-fg-muted)]" : "text-[var(--cv-danger)]"}`}>
            <CodevalancheStudioDisplayMessageText message={input.openFolderError} />
          </div>
        ) : null}
      </div>
    </div>
  )
}
