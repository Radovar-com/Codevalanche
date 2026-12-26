"use client"

import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useId, useRef, useState } from "react"
import { BusyIndicator } from "@/components/ui/screen-states"
import { FolderOpen, GitBranch, Plus, X } from "@/components/ui/icons"
import { StatusPill } from "@/components/ui/status"
import { Switch } from "@/components/ui/switch"
import { Button } from "@/components/ui/button"
import { Card, CardButton } from "@/components/ui/card"
import { Banner } from "@/components/ui/banner"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { readCodevalancheServiceFailureKey } from "@/lib/localization/codevalancheLocalizedFailure.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { pickCodevalancheDesktopGithubImportFolderFromGlobal, pickCodevalancheDesktopWorkspaceFolderFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { CodevalancheStudioProjectIconDialog } from "./CodevalancheStudioProjectIconDialog"
import { CodevalancheStudioProjectIcon as ProjectIcon, CodevalancheStudioProjectIconMark } from "./CodevalancheStudioProjectIcon"
import type { CodevalancheStudioProjectIcon } from "./codevalancheStudioProjectIcons.ts"
import { createCodevalancheStudioHub, startCodevalancheStudioMissionInProject, createCodevalancheStudioNewHubRequestId, isCodevalancheStudioNewHubNameValid, CodevalancheStudioNewHubError, type CodevalancheStudioNewHubRequest, type CodevalancheStudioNewHubResume } from "./codevalancheStudioNewHub.ts"
import { codevalancheExecutionPathKey } from "@/lib/codevalanche/workspace/workspaceExecutionContext.ts"
import type { StudioComposerDraftStorageSubject } from "./containers/studioComposerDraftStorage.ts"

type Context = { kind: "none" } | { kind: "folder"; path: string } | { kind: "repository"; source: string }
type Place = Exclude<Context, { kind: "none" }>
const EXTRA_FOLDER_LIMIT = 32
const samePath = (left: string, right: string) => codevalancheExecutionPathKey(left) === codevalancheExecutionPathKey(right)
const lastSegment = (path: string) => path.split(/[\\/]+/u).filter(Boolean).at(-1) ?? path

/**
 * One dialog makes a project and its Coordonator; see `codevalancheStudioNewHub.ts`.
 *
 * `variant` "project" is the New project window of the Coordinator projects
 * (owner, 9 Nov 2026): several folders, the first one primary, and one box that
 * holds the Coordinator switch and its goal together. Without it the window is
 * exactly today's Missions window, which stays beside the new one.
 */
export function CodevalancheStudioNewHubDialog(input: {
  variant?: "mission" | "project"
  open: boolean
  onOpenChange(open: boolean): void
  subject: StudioComposerDraftStorageSubject | undefined
  openCoordinator(workspaceId: string, signal?: AbortSignal): Promise<string>
  /** The project the person is in: the mission goes to ITS Coordinator unless they choose a new project. */
  project?: { workspaceId: string; name: string } | null
  onCreated(created: { workspaceId: string; conversationId: string; name: string; href: string }): void
}) {
  return input.open ? <NewHubBody {...input} /> : null
}

function NewHubBody(input: Parameters<typeof CodevalancheStudioNewHubDialog>[0]) {
  const { t } = useCodevalancheStudioLocalization()
  const id = useId()
  const [name, setName] = useState("")
  const [goal, setGoal] = useState("")
  const [icon, setIcon] = useState<CodevalancheStudioProjectIcon | null>(null)
  const [iconOpen, setIconOpen] = useState(false)
  const [context, setContext] = useState<Context>({ kind: "none" })
  const project = input.variant === "project"
  const [places, setPlaces] = useState<Place[]>([])
  const [coordinator, setCoordinator] = useState(true)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resume, setResume] = useState<CodevalancheStudioNewHubResume>()
  const [startRequestId] = useState(createCodevalancheStudioNewHubRequestId)
  const [unconfirmed, setUnconfirmed] = useState(false)
  const [inProject, setInProject] = useState(project ? null : input.project ?? null)
  const attempt = useRef<CodevalancheStudioNewHubRequest | null>(null)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])
  const locked = !!resume || unconfirmed
  const nameInvalid = !!name.trim() && !isCodevalancheStudioNewHubNameValid(name)
  const cancel = () => { active.current?.abort(); setCreating(false) }

  async function chooseFolder() {
    if (creating || locked) return
    setError(null)
    const picked = await pickCodevalancheDesktopWorkspaceFolderFromGlobal().catch(() => null)
    if (!picked || picked.canceled) return
    if (!picked.ok || !picked.path) { setError(t("studio.shell.openFolderFailed")); return }
    if (project) {
      const path = picked.path
      setPlaces(current => current.some(place => place.kind === "folder" && samePath(place.path, path)) ? current : [...current, { kind: "folder", path }])
    } else setContext({ kind: "folder", path: picked.path })
    if (!name.trim()) setName(lastSegment(picked.path))
  }

  async function startInProject(project: { workspaceId: string; name: string }) {
    if (creating) return
    setCreating(true); setError(null)
    const controller = new AbortController()
    active.current = controller
    try {
      const started = await startCodevalancheStudioMissionInProject(project, goal,
        { openCoordinator: input.openCoordinator, subject: input.subject, signal: controller.signal })
      if (active.current !== controller) return
      input.onCreated(started)
      input.onOpenChange(false)
    } catch (cause) {
      if (active.current !== controller) return
      setError(t(cause instanceof CodevalancheStudioNewHubError && cause.step === "goal" ? "studio.hub.new.goalNotSaved" : "studio.coordinator.unavailable"))
    } finally {
      if (active.current === controller) { active.current = null; setCreating(false) }
    }
  }

  async function create() {
    if (inProject) { await startInProject(inProject); return }
    if (creating || !name.trim()) return
    if (!resume && !isCodevalancheStudioNewHubNameValid(name)) { setError(t("studio.hub.new.nameInvalid")); return }
    setCreating(true); setError(null)
    const controller = new AbortController()
    active.current = controller
    try {
      const primary: Context = project ? places[0] ?? { kind: "none" } : context
      const extraFolderPaths = project ? places.slice(1).flatMap(place => place.kind === "folder" ? [place.path] : []) : []
      let hubContext: CodevalancheStudioNewHubRequest["context"] = { kind: "none" }
      if (primary.kind === "folder") hubContext = primary
      if (primary.kind === "repository" && !resume && !unconfirmed) {
        if (!primary.source.trim()) { setError(t("studio.hub.new.repositoryMissing")); return }
        // Where the clone goes is asked only now, after everything else is filled in.
        const picked = await pickCodevalancheDesktopGithubImportFolderFromGlobal()
        if (controller.signal.aborted) return
        if (picked.canceled) return
        if (!picked.ok || !picked.path || !picked.pickerProof) { setError(t("studio.shell.chooseCloneFolderFailed")); return }
        hubContext = { kind: "repository", source: primary.source.trim(), destinationParent: picked.path, pickerProof: picked.pickerProof }
      }
      if (controller.signal.aborted) return
      const request = { ...(locked && attempt.current ? attempt.current : { name, context: hubContext, startRequestId }), goal: project && !coordinator ? "" : goal, icon, resume, reconcileOnly: unconfirmed && !resume,
        ...(project ? { coordinator, extraFolderPaths } : {}) }
      attempt.current = request
      const created = await createCodevalancheStudioHub(request,
        { fetch: codevalancheRouteFetch, openCoordinator: input.openCoordinator, subject: input.subject, signal: controller.signal })
      if (active.current !== controller) return
      input.onCreated(created)
      input.onOpenChange(false)
    } catch (cause) {
      if (active.current !== controller) return
      if (cause instanceof CodevalancheStudioNewHubError && cause.resume) setResume(cause.resume)
      if (cause instanceof CodevalancheStudioNewHubError && cause.step === "unconfirmed") setUnconfirmed(true)
      const step = cause instanceof Error && cause.message === "new_hub_coordinator_failed" ? "coordinator" : "project"
      setError(cause instanceof CodevalancheStudioNewHubError && cause.step === "unconfirmed" ? t("studio.hub.new.unconfirmed")
        : cause instanceof CodevalancheStudioNewHubError && cause.step === "rename" ? t("studio.hub.new.renameFailed", { name: cause.resume?.name ?? "" })
        : t(cause instanceof CodevalancheStudioNewHubError && cause.step === "icon" ? "studio.hub.new.iconNotSaved"
        : cause instanceof CodevalancheStudioNewHubError && cause.step === "goal" ? "studio.hub.new.goalNotSaved"
        : cause instanceof CodevalancheStudioNewHubError && cause.step === "folders" ? "studio.hub.project.foldersNotSaved"
        : step === "coordinator" ? "studio.coordinator.unavailable"
        : (cause instanceof CodevalancheStudioNewHubError && cause.step === "project" && readCodevalancheServiceFailureKey(cause.detail)) || "studio.shell.createWorkspaceFailed"))
    } finally {
      if (active.current === controller) { active.current = null; setCreating(false) }
    }
  }

  return <>
    <Dialog open onOpenChange={open => { if (creating) cancel(); else input.onOpenChange(open) }}>
      <DialogContent data-testid="new-hub-dialog" className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t(inProject ? "studio.hub.mission.title" : "studio.hub.new.title")}</DialogTitle>
          <DialogDescription>{inProject ? t("studio.hub.mission.description", { name: inProject.name }) : t(project ? "studio.hub.project.description" : "studio.hub.new.description")}</DialogDescription>
        </DialogHeader>
        <form className={project ? "flex min-w-0 flex-col gap-6" : "space-y-6"} onSubmit={event => { event.preventDefault(); void create() }}>
          {/* ui-1145 (owner, 9 Nov 2026: "spacing infim"): a `contents` fieldset took its
              sections out of the form's spacing, so they sat glued together. Today's Missions window
              keeps its own markup (owner, 12:25Z: Missions stays as it is). */}
          <fieldset disabled={creating} className={project ? "m-0 flex min-w-0 flex-col gap-6 border-0 p-0" : "contents"}>
          {inProject ? <Card variant="inset" padding="sm" data-testid="new-hub-in-project" className="flex items-center gap-2">
            <ProjectIcon workspaceId={inProject.workspaceId} size={18} fallbackName={inProject.name} />
            <span className="min-w-0 flex-1 truncate font-medium">{inProject.name}</span>
            <Button type="button" variant="ghost" size="sm" data-testid="new-hub-new-project-instead" onClick={() => setInProject(null)}>{t("studio.hub.mission.newProjectInstead")}</Button>
          </Card> : <>
          <div className="space-y-2">
            <label htmlFor={`${id}-name`} className="text-sm font-medium text-[var(--cv-fg)]">{t("studio.projectSettings.name")}</label>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="icon" data-testid="new-hub-icon" aria-label={t("studio.projectSettings.chooseIcon")}
                title={t("studio.projectSettings.chooseIcon")} onClick={() => setIconOpen(true)} className={project ? "size-10 shrink-0" : "size-[var(--cv-control-md)] shrink-0"}>
                <CodevalancheStudioProjectIconMark icon={icon} fallbackName={name} size={20} />
              </Button>
              <Input id={`${id}-name`} data-testid="new-hub-name" autoFocus value={name}
                readOnly={locked}
                aria-invalid={project ? nameInvalid || undefined : nameInvalid} aria-describedby={!project || nameInvalid ? `${id}-name-limit` : undefined}
                placeholder={t("studio.hub.new.namePlaceholder")} onChange={event => setName(event.target.value)} />
            </div>
            {/* The length rule shows only when the name breaks it, not as a standing line. */}
            {!project ? <p id={`${id}-name-limit`} className="text-xs text-[var(--cv-fg-muted)]">{t("studio.hub.new.nameInvalid")}</p>
              : nameInvalid ? <p id={`${id}-name-limit`} className="text-xs text-[var(--cv-danger)]">{t("studio.hub.new.nameInvalid")}</p> : null}
          </div>
          </>}
          {project ? null : <div className="space-y-2">
            <label htmlFor={`${id}-goal`} className="text-sm font-medium text-[var(--cv-fg)]">
              {t("studio.hub.new.goal")} <span className="font-normal text-[var(--cv-fg-muted)]">{t("studio.hub.new.optional")}</span>
            </label>
            <Textarea id={`${id}-goal`} data-testid="new-hub-goal" value={goal} className="max-h-48 min-h-24"
              placeholder={t("studio.hub.new.goalPlaceholder")} onChange={event => setGoal(event.target.value)} />
            <p className="text-xs text-[var(--cv-fg-muted)]">{goal.trim() ? t("studio.hub.new.goalHintSend") : t("studio.hub.new.goalHintEmpty")}</p>
          </div>}
          {project ? <ProjectFolders places={places} locked={locked} onAdd={() => void chooseFolder()}
            onAddRepository={() => setPlaces(current => current.some(place => place.kind === "repository") ? current : [{ kind: "repository", source: "" }, ...current])}
            onChange={setPlaces} /> : null}
          {project ? <CoordinatorBox id={id} on={coordinator} onChange={setCoordinator} goal={goal} onGoal={setGoal} /> : null}
          {project || inProject ? null : <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-[var(--cv-fg)]">
                {t("studio.hub.new.context")} <span className="font-normal text-[var(--cv-fg-muted)]">{t("studio.hub.new.optional")}</span>
              </span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="ghost" size="icon-sm" disabled={locked} data-testid="new-hub-context-add" aria-label={t("studio.hub.new.addContext")} title={t("studio.hub.new.addContext")}>
                    <Plus aria-hidden className="size-[var(--cv-icon)]" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem data-testid="new-hub-context-folder" onSelect={() => void chooseFolder()}>
                    <FolderOpen aria-hidden className="size-[var(--cv-icon)]" />{t("studio.hub.new.addFolder")}
                  </DropdownMenuItem>
                  <DropdownMenuItem data-testid="new-hub-context-repository" onSelect={() => setContext({ kind: "repository", source: "" })}>
                    <GitBranch aria-hidden className="size-[var(--cv-icon)]" />{t("studio.hub.new.addRepository")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {context.kind === "none" ? <CardButton type="button" data-testid="new-hub-context-empty" onClick={() => void chooseFolder()}
              className="flex w-full flex-col items-center gap-1 text-center text-platform-caption">
              <FolderOpen aria-hidden className="size-[var(--cv-icon)]" />{t("studio.hub.new.contextEmpty")}
            </CardButton> : null}
            {context.kind === "folder" ? <Card variant="inset" padding="sm" data-testid="new-hub-context-chip" title={context.path} className="flex items-center gap-2">
              <FolderOpen aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <span className="min-w-0 flex-1 truncate">{context.path}</span>
              <Button type="button" variant="ghost" size="icon-sm" disabled={locked} aria-label={t("studio.core.removeReference")} onClick={() => setContext({ kind: "none" })}><X aria-hidden className="size-[var(--cv-icon)]" /></Button>
            </Card> : null}
            {context.kind === "repository" ? <div className="flex items-center gap-2">
              <GitBranch aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
              <Input data-testid="new-hub-repository" autoFocus value={context.source} readOnly={locked} placeholder="github.com/owner/repo"
                onChange={event => setContext({ kind: "repository", source: event.target.value })} />
              <Button type="button" variant="ghost" size="icon-sm" disabled={locked} aria-label={t("studio.core.removeReference")} onClick={() => setContext({ kind: "none" })}><X aria-hidden className="size-[var(--cv-icon)]" /></Button>
            </div> : null}
          </div>}
          </fieldset>
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <DialogFooter>
            <Button type="button" variant={project ? "secondary" : "ghost"} onClick={() => { if (creating) cancel(); else input.onOpenChange(false) }}>{t("studio.core.cancel")}</Button>
            {creating ? <BusyIndicator size="sm" showLabel label={t("studio.core.loading")} testId="new-hub-create" /> : <>
              {inProject ? <Button type="submit" data-testid="new-hub-create">{t("studio.hub.mission.start")}</Button>
                : name.trim() ? <Button type="submit" data-testid="new-hub-create">{t(locked ? "studio.core.retry" : "studio.hub.new.create")}</Button> : null}</>}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <CodevalancheStudioProjectIconDialog open={iconOpen} onOpenChange={setIconOpen} projectName={name || t("studio.hub.new.namePlaceholder")} current={icon} onSave={setIcon} />
  </>
}

/** The project's folders: the first is the primary one the project lives in; X removes, "Make primary" moves one first. */
function ProjectFolders(input: { places: Place[]; locked: boolean; onAdd(): void; onAddRepository(): void; onChange(next: Place[]): void }) {
  const { t } = useCodevalancheStudioLocalization()
  const { places, locked } = input
  const remove = (index: number) => input.onChange(places.filter((_, at) => at !== index))
  const makePrimary = (index: number) => input.onChange([places[index]!, ...places.filter((_, at) => at !== index)])
  const repositoryFirst = places[0]?.kind === "repository"
  const room = places.length <= EXTRA_FOLDER_LIMIT
  return <div className="space-y-2" data-testid="new-project-folders">
    <span className="text-sm font-medium text-[var(--cv-fg)]">{t("studio.hub.project.folders")}</span>
    {places.length === 0 ? <div className="space-y-2">
      <CardButton type="button" data-testid="new-hub-context-empty" onClick={input.onAdd}
        padding="sm" className="flex w-full items-center gap-2 text-sm text-[var(--cv-fg-muted)]">
        <FolderOpen aria-hidden className="size-[var(--cv-icon)] shrink-0" /><span className="min-w-0 flex-1">{t("studio.hub.new.contextEmpty")}</span>
      </CardButton>
      {locked ? null : <Button type="button" variant="ghost" size="sm" data-testid="new-hub-context-repository" onClick={input.onAddRepository}>
        <GitBranch aria-hidden className="size-[var(--cv-icon)]" />{t("studio.hub.new.addRepository")}
      </Button>}
    </div> : <ul className="space-y-2">
      {places.map((place, index) => <li key={place.kind === "folder" ? place.path : "repository"}>
        <Card variant="inset" padding="sm" data-testid="new-project-folder" title={place.kind === "folder" ? place.path : undefined} className="flex items-center gap-2">
          {place.kind === "folder" ? <FolderOpen aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" /> : <GitBranch aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />}
          {place.kind === "folder" ? <span className="min-w-0 flex-1 truncate">{place.path}</span>
            : <Input data-testid="new-hub-repository" autoFocus value={place.source} readOnly={locked} placeholder="github.com/owner/repo" className="min-w-0 flex-1"
              onChange={event => input.onChange(places.map((entry, at) => at === index ? { kind: "repository", source: event.target.value } : entry))} />}
          {index === 0 ? <StatusPill data-testid="new-project-primary">{t("studio.hub.project.primary")}</StatusPill>
            : !locked && !repositoryFirst ? <Button type="button" variant="ghost" size="sm" data-testid="new-project-make-primary" onClick={() => makePrimary(index)}>{t("studio.hub.project.makePrimary")}</Button> : null}
          {locked ? null : <Button type="button" variant="ghost" size="icon-sm" aria-label={t("studio.core.removeReference")} onClick={() => remove(index)}><X aria-hidden className="size-[var(--cv-icon)]" /></Button>}
        </Card>
      </li>)}
    </ul>}
    {locked || places.length === 0 || !room ? null : <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" data-testid="new-project-add-folder"><Plus aria-hidden className="size-[var(--cv-icon)]" />{t("studio.hub.new.addFolder")}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem data-testid="new-hub-context-folder" onSelect={input.onAdd}><FolderOpen aria-hidden className="size-[var(--cv-icon)]" />{t("studio.hub.new.addFolder")}</DropdownMenuItem>
        {places.some(place => place.kind === "repository") ? null : <DropdownMenuItem data-testid="new-hub-context-repository" onSelect={input.onAddRepository}>
          <GitBranch aria-hidden className="size-[var(--cv-icon)]" />{t("studio.hub.new.addRepository")}
        </DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>}
  </div>
}

/** The Coordinator's switch and its goal live in one box (owner, 9 Nov 2026). */
function CoordinatorBox(input: { id: string; on: boolean; onChange(on: boolean): void; goal: string; onGoal(goal: string): void }) {
  const { t } = useCodevalancheStudioLocalization()
  return <Card variant="inset" padding="md" data-testid="new-project-coordinator" className="space-y-3">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <label htmlFor={`${input.id}-coordinator`} className="text-sm font-medium text-[var(--cv-fg)]">{t("studio.coordinator.title")}</label>
        <p className="text-xs text-[var(--cv-fg-muted)]">{t(input.on ? "studio.hub.project.coordinatorDescription" : "studio.hub.project.coordinatorOff")}</p>
      </div>
      <Switch id={`${input.id}-coordinator`} data-testid="new-project-coordinator-switch" checked={input.on} onCheckedChange={input.onChange} />
    </div>
    {input.on ? <div className="space-y-2">
      <label htmlFor={`${input.id}-goal`} className="text-sm font-medium text-[var(--cv-fg)]">
        {t("studio.hub.new.goal")} <span className="font-normal text-[var(--cv-fg-muted)]">{t("studio.hub.new.optional")}</span>
      </label>
      <Textarea id={`${input.id}-goal`} data-testid="new-hub-goal" value={input.goal} className="max-h-48 min-h-24"
        placeholder={t("studio.hub.new.goalPlaceholder")} onChange={event => input.onGoal(event.target.value)} />
      <p className="text-xs text-[var(--cv-fg-muted)]">{input.goal.trim() ? t("studio.hub.new.goalHintSend") : t("studio.hub.new.goalHintEmpty")}</p>
    </div> : null}
  </Card>
}
