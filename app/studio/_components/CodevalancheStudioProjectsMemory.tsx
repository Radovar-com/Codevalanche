"use client"
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react"
import { EmptyState, BusyIndicator } from "@/components/ui/screen-states"
import { ArrowLeft, Pencil, Plus, Trash2 } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { SearchField } from "@/components/ui/search-field"
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef"
import { formatCodevalancheGroupedInteger } from "@/lib/localization/codevalancheDisplayFormat"
import { formatCodevalancheDate } from "@/lib/localization/codevalancheTimeFormat"
import { SETTINGS_GROUP_TITLE_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS } from "@/lib/ui/settings-layout-styles"
import { getCodevalancheSessionSnapshot, getCodevalancheSessionServerSnapshot, subscribeToCodevalancheSession } from "@/lib/codevalanche/session/codevalancheSessionStore"
import type { ProjectsMemoryFile, ProjectsMemoryFileInfo } from "../../../lib/codevalanche/workspace/workspaceProjectsMemoryTypes.ts"
import { CodevalancheProjectsSettingsAuthorizationError, fetchCodevalancheStudioProjectsView, requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import { useCodevalancheStudioProjectsView } from "./useCodevalancheStudioProjectsView.ts"
import { readCodevalancheProjectsErrorMessageKey, readCodevalancheProjectsResponseError, type ProjectsErrorMessageKey } from "../../../lib/projects/codevalancheProjectsErrors.ts"
import { CodevalancheStudioMemoryMove } from "./CodevalancheStudioMemoryMove.tsx"
import { CodevalancheStudioMemorySeen } from "./CodevalancheStudioMemorySeen.tsx"
import { CodevalancheStudioSendMemory } from "./CodevalancheStudioSendMemory.tsx"
import { CodevalancheStudioStartMemory } from "./CodevalancheStudioStartMemory.tsx"
import { CodevalancheStudioFileMarkdownPreview } from "./CodevalancheStudioFileMarkdownPreview.tsx"
import { submitCoordinatorMemoryPrompt } from "./containers/codevalancheMemoryPrompt.ts"
import { CodevalancheStudioComposerForm, CodevalancheStudioComposerSurface } from "./CodevalancheStudioComposerSurface.tsx"
import { CodevalancheStudioComposerEditorRow } from "./CodevalancheStudioComposerEditorRowView.tsx"
import { useCodevalancheStudioComposerEditorLayout } from "./useCodevalancheStudioComposerEditorLayout.ts"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import { codevalancheDensityScale } from "@/lib/ui/codevalanche-appearance-density.ts"

type MemoryPromptDraft = { text: string; uncertain: boolean }
const noSessionSubscription = () => () => {}

export function CodevalancheProjectMemoryInstructions(input: {
  value: string
  maxChars: number
  canSave: boolean
  onChange(value: string): void
  onSave(): void
}) {
  const id = useId()
  // The engine counts as `length` does (UTF-16 units). A text over the limit stays whole in the box; it is only not saved.
  const over = input.value.length - input.maxChars
  const message = over > 0 ? studioT("studio.projects.configuration.instructionsOver", { count: formatCodevalancheGroupedInteger(over) }) : ""
  // Told to a screen reader once the typing rests, not at each key.
  const [spoken, setSpoken] = useState("")
  useEffect(() => { const timer = window.setTimeout(() => setSpoken(message), 1000); return () => window.clearTimeout(timer) }, [message])
  return <div className="space-y-2">
    <label htmlFor={id} className={SETTINGS_GROUP_TITLE_CLASS}>{studioT("studio.remaining.instructions")}</label>
    <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{studioT("studio.projects.configuration.instructionsDescription")}</p>
    <Textarea id={id} dir="auto" className="min-h-32 max-h-48 resize-y text-platform-body-lg" aria-invalid={over > 0 ? true : undefined}
      value={input.value} onChange={event => input.onChange(event.target.value)} />
    <div className="flex flex-wrap justify-between gap-x-3 text-[var(--cv-fg-muted)]">
      <span aria-hidden data-testid="projects-instructions-over">{message}</span><span role="status" className="sr-only">{spoken}</span>
      <bdi dir="ltr" data-testid="projects-instructions-count" className="ms-auto">{input.value.length} / {input.maxChars}</bdi>
    </div>
    {input.canSave && over <= 0 ? <Button type="button" className="min-h-[var(--cv-control-lg)] w-full text-platform-body-lg" onClick={input.onSave}>{studioT("studio.core.save")}</Button> : null}
  </div>
}

export function CodevalancheStudioProjectsMemory(input: { workspaceId: string; conversationId: string; enabled: boolean; onAuthorizationFailure(): void }) {
  const session = useSyncExternalStore(input.enabled ? subscribeToCodevalancheSession : noSessionSubscription, getCodevalancheSessionSnapshot, getCodevalancheSessionServerSnapshot).session
  const scopeKey = JSON.stringify([session?.tenantId ?? null, session?.userId ?? null, input.workspaceId, input.conversationId])
  return <ScopedProjectsMemory key={scopeKey} {...input} session={session} scopeKey={scopeKey} />
}

function ScopedProjectsMemory(input: {
  workspaceId: string; conversationId: string; enabled: boolean; onAuthorizationFailure(): void
  session: ReturnType<typeof getCodevalancheSessionSnapshot>["session"]; scopeKey: string
}) {
  const memory = useCodevalancheStudioProjectsView({ ...input, view: "memory", query: { conversationId: input.conversationId } })
  const [instructions, setInstructions] = useState(""), last = useRef("")
  const [file, setFile] = useState<ProjectsMemoryFile | null>(null), [name, setName] = useState(""), [content, setContent] = useState("")
  const [operation, setOperation] = useState<{ phase: "idle" | "pending" } | { phase: "failed"; key: ProjectsErrorMessageKey }>({ phase: "idle" })
  const [confirmDelete, setConfirmDelete] = useState(false)
  const pending = operation.phase === "pending"
  const failureKey = operation.phase === "failed" ? operation.key : null
  const [detailOpen, setDetailOpen] = useState(false), [editing, setEditing] = useState(false), [backBlocked, setBackBlocked] = useState(false)
  const [prompt, setPrompt] = useState(""), [promptPending, setPromptPending] = useState(false)
  const [fileSearch, setFileSearch] = useState("")
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null)
  const { state: appearance } = useCodevalancheAppearance()
  useCodevalancheStudioComposerEditorLayout({ textareaRef: promptInputRef, value: prompt, densityScale: codevalancheDensityScale(appearance.uiDensity),
    isVoiceRecording: false, layoutKey: `${detailOpen}:${name}:${editing}:${file?.version ?? ""}` })
  const [promptFeedback, setPromptFeedback] = useState<{ kind: "status" | "error"; text: string; uncertain?: boolean } | null>(null)
  const promptDrafts = useRef(new Map<string, MemoryPromptDraft>())
  const promptRequest = useRef(0), promptInFlight = useRef(false), selectedFile = useRef("")
  const request = useRef(0)
  const { session, scopeKey } = input
  const currentScope = useRef(scopeKey)
  currentScope.current = scopeKey
  // Reads refresh the saved baseline; typing owns the selected file's draft.
  const draft = useRef({ name: "", dirty: false, revision: 0 })
  const existingTarget = useRef<string | null>(null)
  const promptStorageKey = (fileName: string) => {
    const identity = session
    if (!identity?.tenantId || !identity.userId) return null
    return `codevalanche:memory-prompt:${[identity.tenantId, identity.userId, input.workspaceId, input.conversationId, fileName].map(encodeURIComponent).join(":")}`
  }
  const rememberPrompt = (fileName: string, value: MemoryPromptDraft | null) => {
    if (value) promptDrafts.current.set(fileName, value); else promptDrafts.current.delete(fileName)
    try {
      const key = promptStorageKey(fileName)
      if (!key) return
      if (value) window.sessionStorage.setItem(key, JSON.stringify(value)); else window.sessionStorage.removeItem(key)
    } catch (error) {
      // The live draft stays in this window.
      globalThis.console?.warn("Codevalanche memory draft was not stored", error)
    }
  }
  const recallPrompt = (fileName: string): MemoryPromptDraft | null => {
    const current = promptDrafts.current.get(fileName)
    if (current) return current
    try {
      const key = promptStorageKey(fileName)
      const raw = key ? window.sessionStorage.getItem(key) : null
      const value: unknown = raw ? JSON.parse(raw) : null
      if (value && typeof value === "object" && "text" in value && typeof value.text === "string") {
        const draft = { text: value.text, uncertain: "uncertain" in value && value.uncertain === true }
        promptDrafts.current.set(fileName, draft)
        return draft
      }
    } catch (error) {
      // The file still opens, without the stored draft.
      globalThis.console?.warn("Codevalanche memory draft was not read", error)
    }
    return null
  }
  useEffect(() => { const text = memory.data?.instructions.text ?? "", previous = last.current; last.current = text; setInstructions(value => value === previous ? text : value) }, [memory.data?.instructions.text])
  useEffect(() => {
    draft.current = { name: "", dirty: false, revision: 0 }
    existingTarget.current = null
    setFile(null); setName(""); setContent(""); setOperation({ phase: "idle" }); setConfirmDelete(false)
    setDetailOpen(false); setEditing(false); setBackBlocked(false); setPrompt(""); setPromptPending(false); setPromptFeedback(null); setFileSearch("")
    promptDrafts.current.clear(); selectedFile.current = ""; promptInFlight.current = false; promptRequest.current++
    return () => { request.current++; promptRequest.current++ }
  }, [scopeKey])
  const error = (value: unknown) => {
    setOperation({ phase: "failed", key: readCodevalancheProjectsErrorMessageKey(value) })
    if (value instanceof CodevalancheProjectsSettingsAuthorizationError) input.onAuthorizationFailure()
  }
  const loadFile = async (entry: ProjectsMemoryFileInfo | null, newName = "") => {
    const targetName = entry?.name ?? newName
    setDetailOpen(true); setBackBlocked(false)
    if (selectedFile.current !== targetName) {
      selectedFile.current = targetName; promptRequest.current++; promptInFlight.current = false
      const saved = recallPrompt(targetName)
      setPromptPending(false); setPrompt(saved?.text ?? "")
      setPromptFeedback(saved?.uncertain ? { kind: "error", uncertain: true, text: studioT("studio.previewAnnotation.turn.queueUnconfirmed") } : null)
      setEditing(!entry)
    }
    existingTarget.current = entry?.name ?? null
    if (draft.current.name !== targetName) {
      draft.current = { name: targetName, dirty: false, revision: draft.current.revision + 1 }
      setFile(null); setName(targetName); setContent("")
    }
    const ticket = ++request.current
    setOperation({ phase: "pending" })
    const current = () => ticket === request.current && currentScope.current === scopeKey
    try {
      const next = entry ? await fetchCodevalancheStudioProjectsView(input.workspaceId, "memory_file", { name: entry.name, conversationId: input.conversationId }) : null
      if (!current()) return
      setFile(next); setName(next?.name ?? newName)
      if (!draft.current.dirty) setContent(next?.content ?? "")
      setOperation({ phase: "idle" })
    } catch (value) { if (current()) error(value) }
  }
  const mutate = async (body: unknown, after?: (current: () => boolean) => Promise<void>) => {
    const ticket = ++request.current
    const current = () => ticket === request.current && currentScope.current === scopeKey
    setOperation({ phase: "pending" })
    try {
      await requestCodevalancheStudioProjectsAction(input.workspaceId, { ...body as Record<string, unknown>, conversationId: input.conversationId })
      if (!current()) return false
      await memory.reload()
      if (!current()) return false
      if (after) await after(current)
      if (!current()) return false
      setOperation({ phase: "idle" })
      return true
    } catch (value) { if (current()) error(value); return false }
  }
  if (memory.loading && !memory.data) return <SkeletonRegion label={studioT("studio.core.loading")}><Skeleton className="h-24 w-full" /></SkeletonRegion>
  if (!memory.data) return memory.failed ? <div className="space-y-2"><p role="alert">{studioT("studio.projects.errors.failed")}</p><Button type="button" variant="outline" className="min-h-[var(--cv-control-lg)] w-full text-platform-body-lg" onClick={() => void memory.reload()}>{studioT("studio.core.tryAgain")}</Button></div> : null
  const data = memory.data, validName = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,119}\.md$/u.test(name) && (name.toLowerCase() !== "memory.md" || name === "MEMORY.md")
  const normalizeSearch = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase()
  const query = normalizeSearch(fileSearch.trim())
  const indexMatches = Boolean(data.index && normalizeSearch(data.index.name).includes(query))
  const matchingTopics = data.topics.filter(topic => normalizeSearch(topic.name).includes(query))
  const retryEntry = [data.index, ...data.topics].find(entry => entry?.name === existingTarget.current) ?? null
  const fileRow = (entry: ProjectsMemoryFileInfo | null, fallbackName: string) => <div key={entry?.name ?? fallbackName} className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--cv-border-subtle)] py-2">
    <Button type="button" variant="native" size="unstyled" className="min-h-10 min-w-0 truncate text-start underline underline-offset-4" onClick={() => void loadFile(entry, fallbackName)}><bdi>{entry?.name ?? fallbackName}</bdi></Button>
    {entry ? <span className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.updated")} <time dateTime={entry.updatedAt}>{formatCodevalancheDate(entry.updatedAt, getCodevalancheTimePresentation())}</time></span> : null}
  </div>
  const hasUnsavedFile = file ? draft.current.dirty && content !== file.content : draft.current.dirty || name !== selectedFile.current
  const goBack = () => {
    if (pending || promptInFlight.current) return
    if (hasUnsavedFile) { setBackBlocked(true); return }
    setOperation({ phase: "idle" })
    setBackBlocked(false); setEditing(false); setDetailOpen(false)
  }
  const sendPrompt = async () => {
    // Send stays usable when the box is empty (owner: no greyed-out controls); it just puts the cursor there.
    if (file && !prompt.trim()) { promptInputRef.current?.focus(); return }
    if (!file || !validName || promptInFlight.current || promptFeedback?.uncertain) return
    // n10 F3 (d): the folder the memory really is in (the app's data when the repository keeps none).
    const memoryFolder = data?.location?.folder ?? "docs/project-memory/"
    const selected = file.name, text = prompt, ticket = ++promptRequest.current, storageKey = promptStorageKey(file.name)
    const scope = scopeKey
    const response = submitCoordinatorMemoryPrompt({ workspaceId: input.workspaceId, conversationId: input.conversationId,
      prompt: `${studioT("studio.recipes.file")}: ${memoryFolder}${selected}\n\n${text.trim()}` })
    if (!response) { setPromptFeedback({ kind: "error", text: studioT("studio.componentCopy.routeFailed") }); return }
    promptInFlight.current = true; setPromptPending(true); setPromptFeedback(null)
    const current = () => ticket === promptRequest.current && currentScope.current === scope && selectedFile.current === selected
    // A submitted request can finish after the dialog closes or the user switches accounts.
    // Update only the original identity's unchanged stored draft, never a newer edit.
    const settleStoredDraft = (uncertain: boolean) => {
      if (!storageKey) return
      try {
        const raw = window.sessionStorage.getItem(storageKey)
        const saved: unknown = raw ? JSON.parse(raw) : null
        if (!saved || typeof saved !== "object" || !("text" in saved) || saved.text !== text) return
        if (uncertain) window.sessionStorage.setItem(storageKey, JSON.stringify({ text, uncertain: true }))
        else window.sessionStorage.removeItem(storageKey)
      } catch (error) {
        // An unconfirmed draft is kept rather than guessed at.
        globalThis.console?.warn("Codevalanche memory draft was not settled", error)
      }
    }
    try {
      const outcome = await response
      if (!outcome || !outcome.accepted) {
        const unknown = !!outcome && outcome.reason === "queue_outcome_unknown"
        if (unknown) settleStoredDraft(true)
        if (!current()) return
        if (unknown) rememberPrompt(selected, { text: promptDrafts.current.get(selected)?.text ?? text, uncertain: true })
        setPromptFeedback({ kind: "error", uncertain: unknown, text: unknown ? studioT("studio.previewAnnotation.turn.queueUnconfirmed")
          : outcome && outcome.message ? outcome.message : studioT("studio.componentCopy.routeFailed") })
        return
      }
      settleStoredDraft(false)
      if (!current()) return
      if (promptDrafts.current.get(selected)?.text === text) { rememberPrompt(selected, null); setPrompt("") }
      setPromptFeedback({ kind: "status", text: studioT(outcome.admitted === "queued" ? "studio.core.followUpQueued" : "studio.core.queuedFollowUpStateSent") })
    } catch {
      settleStoredDraft(true)
      if (current()) { rememberPrompt(selected, { text: promptDrafts.current.get(selected)?.text ?? text, uncertain: true }); setPromptFeedback({ kind: "error", uncertain: true, text: studioT("studio.previewAnnotation.turn.queueUnconfirmed") }) }
    } finally {
      if (current()) { promptInFlight.current = false; setPromptPending(false) }
    }
  }
  if (detailOpen && name) return <div className="flex min-h-0 min-w-0 flex-1 flex-col space-y-4" data-testid="projects-memory-detail">
    <div className="flex items-center justify-between gap-3">
      <Button type="button" variant="ghost" size="sm" onClick={goBack}><ArrowLeft aria-hidden className="size-[var(--cv-icon)]" />{studioT("studio.projects.configuration.memory")}</Button>
      <div className="flex items-center gap-1">
        {file && !editing && !pending && !promptPending ? <Button type="button" variant="ghost" size="sm" onClick={() => { setEditing(true); setBackBlocked(false) }}><Pencil aria-hidden className="size-[var(--cv-icon)]" />{studioT("studio.remaining.edit")}</Button> : null}
        {file && !pending && !promptPending ? <Button type="button" variant="ghost" size="sm" className="text-[var(--cv-danger)]" onClick={() => setConfirmDelete(true)}><Trash2 aria-hidden className="size-[var(--cv-icon)]" />{studioT("studio.core.delete")}</Button> : null}
      </div>
    </div>
    {file || existingTarget.current ? <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1"><h3 className={SETTINGS_GROUP_TITLE_CLASS}><bdi>{existingTarget.current ?? name}</bdi></h3>
      {file ? <span className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.core.updated")} <time dateTime={file.updatedAt}>{formatCodevalancheDate(file.updatedAt, getCodevalancheTimePresentation())}</time></span> : null}</div>
      : <label className="block space-y-2">{studioT("studio.projects.configuration.topicName")}<Input dir="auto" className="min-h-[var(--cv-control-lg)] text-platform-body-lg" value={name} readOnly={pending} onChange={event => {
        draft.current.name = event.target.value; draft.current.revision++; setName(event.target.value)
      }} /></label>}
    {file?.name === "MEMORY.md" && !editing && !pending ? <CodevalancheStudioMemoryMove workspaceId={input.workspaceId} conversationId={input.conversationId} index={file}
      onMoved={() => { void memory.reload(); void loadFile(file) }} /> : null}
    {editing || !file ? <div className="flex min-h-0 flex-1 flex-col gap-2">
      <label htmlFor="projects-memory-file" className="block">{studioT("studio.projects.configuration.topicContent")}</label>
      <Textarea id="projects-memory-file" dir="auto" className="min-h-40 flex-1 resize-none text-platform-body-lg" value={content} onChange={event => {
        draft.current.dirty = true; draft.current.revision++; setContent(event.target.value); setEditing(true); setBackBlocked(false)
      }} />
      <div className="flex flex-wrap gap-2">
        {!pending && validName && new TextEncoder().encode(content).byteLength <= data.limits.fileBytes && content !== file?.content ? <Button type="button" onClick={() => {
          const saved = content, revision = draft.current.revision
          void mutate({ action: "memory_file", name, content: saved, expectedVersion: file?.version ?? "absent" }, async current => {
            const next = await fetchCodevalancheStudioProjectsView(input.workspaceId, "memory_file", { name, conversationId: input.conversationId })
            if (!current()) return
            if (!next) throw readCodevalancheProjectsResponseError(null, "projects_settings_unavailable")
            setFile(next); selectedFile.current = next.name
            if (draft.current.revision === revision) { draft.current = { name: next.name, dirty: false, revision }; setContent(next.content); setEditing(false); setBackBlocked(false) }
          })
        }}>{studioT("studio.core.save")}</Button> : null}
        {!pending ? <Button type="button" variant="ghost" onClick={() => {
          setOperation({ phase: "idle" })
          if (file) { draft.current = { name: file.name, dirty: false, revision: draft.current.revision + 1 }; setContent(file.content); setEditing(false); setBackBlocked(false) }
          else { draft.current = { name: "", dirty: false, revision: draft.current.revision + 1 }; setName(""); selectedFile.current = ""; setDetailOpen(false); setBackBlocked(false) }
        }}>{studioT("studio.core.cancel")}</Button> : null}
      </div>
    </div> : <div className="min-h-40 flex-1 overflow-y-auto rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] text-sm [&_h1]:text-lg [&_h2]:text-base [&_h3]:text-sm [&_p]:leading-[calc(22/14)] [&_li]:leading-[calc(22/14)] [&_[data-testid=codevalanche-studio-file-markdown-preview]]:px-4 [&_[data-testid=codevalanche-studio-file-markdown-preview]>div]:max-w-none"><CodevalancheStudioFileMarkdownPreview content={file.content} /></div>}
    {backBlocked ? <p role="alert" className="text-[var(--cv-warning)]">{studioT("studio.handoff.unsaved")}</p> : null}
    {pending ? <BusyIndicator className="flex" label={studioT("studio.core.loading")} /> : null}
    {failureKey ? <div className="space-y-2"><p role="alert">{studioT(failureKey)}</p>
      {!pending && retryEntry ? <Button type="button" variant="outline" onClick={() => void loadFile(retryEntry)}>{studioT("studio.core.tryAgain")}</Button> : null}</div> : null}
    {file && !editing ? <div className="sticky bottom-0 z-[var(--cv-layer-sticky)] mt-auto shrink-0 bg-[var(--cv-surface)] pt-2">
      {promptPending ? <BusyIndicator className="flex" label={studioT("studio.core.loading")} /> : null}
      {promptFeedback ? <p role={promptFeedback.kind === "error" ? "alert" : "status"} className={promptFeedback.kind === "error" ? "text-[var(--cv-danger)]" : "text-[var(--cv-fg-muted)]"}>{promptFeedback.text}</p> : null}
      <CodevalancheStudioComposerForm isNewConversationDraft={false} onSubmit={event => { event.preventDefault(); void sendPrompt() }}>
        <CodevalancheStudioComposerSurface isNewConversationDraft={false}>
          <div className="[&_[data-testid=codevalanche-composer-editor-row]]:items-center">
            <CodevalancheStudioComposerEditorRow
              input={{ selectedWorkspace: { id: input.workspaceId }, conversationId: input.conversationId, agentPrompt: prompt,
                onChangeAgentPrompt: value => { setPrompt(value); rememberPrompt(file.name, { text: value, uncertain: false }); setPromptFeedback(null) },
                chatInputRef: promptInputRef, isRunningAgent: false, isSubmittingPrompt: promptPending, recoveryContinuePending: false }}
              labelOverride={studioT("studio.coordinator.coordinatorPlaceholder")} placeholderOverride={studioT("studio.coordinator.coordinatorPlaceholder")}
              canSubmitPrompt={!promptPending && !promptFeedback?.uncertain} canQueuePrompt={false}
              composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null}
              isNewConversationDraft={false} slashCommandMenuOpen={false} slashMenuCommands={[]} activeSlashCommandDescendant={undefined}
              handleComposerKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  event.preventDefault(); if (event.currentTarget.value.trim()) event.currentTarget.form?.requestSubmit()
                }
              }}
              handlePasteAttachment={() => {}} setSlashCommandTriggerFromTextarea={() => {}} syncAgentPromptFromTextarea={() => {}}
            />
          </div>
        </CodevalancheStudioComposerSurface>
      </CodevalancheStudioComposerForm>
    </div> : null}
    <ConfirmDialog open={confirmDelete} onOpenChange={setConfirmDelete} title={studioT("studio.files.deleteTitle")} objectName={name} description={studioT("studio.projects.configuration.deleteMemoryDescription")}
      contentClassName="text-platform-body-lg [&_p]:text-[length:var(--type-body-lg)] [&_button]:min-h-[var(--cv-control-lg)] [&_button]:text-[length:var(--type-body-lg)]"
      confirmLabel={studioT("studio.core.delete")} isPending={pending} error={failureKey ? studioT(failureKey) : null} onConfirm={() => {
        if (file) void mutate({ action: "memory_delete", name: file.name, expectedVersion: file.version }).then(ok => { if (ok) {
          rememberPrompt(file.name, null); setPrompt(""); setPromptFeedback(null)
          draft.current = { name: "", dirty: false, revision: draft.current.revision + 1 }
          setConfirmDelete(false); setFile(null); setName(""); setContent(""); setDetailOpen(false); selectedFile.current = ""
        } })
      }} />
  </div>
  return <div className="min-w-0 space-y-8">
    {memory.failed ? <div className="space-y-2" data-testid="projects-memory-stale"><p role="alert">{studioT("studio.projects.errors.failed")}</p><Button type="button" variant="outline" size="sm" onClick={() => void memory.reload()}>{studioT("studio.core.tryAgain")}</Button></div> : null}
    <CodevalancheProjectMemoryInstructions value={instructions} maxChars={data.instructions.maxChars}
      canSave={!pending && instructions !== data.instructions.text} onChange={setInstructions}
      onSave={() => void mutate({ action: "instructions", conversationId: input.conversationId, expectedRevision: data.instructions.revision, text: instructions })} />
    <CodevalancheStudioStartMemory workspaceId={input.workspaceId} />
    <CodevalancheStudioSendMemory workspaceId={input.workspaceId} saved={data} />
    <div className="space-y-3"><div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 space-y-1"><h3 className={SETTINGS_GROUP_TITLE_CLASS}>{studioT("studio.projects.configuration.index")}</h3>
        {data.location && !data.location.inRepo ? <p data-testid="projects-memory-location" className={SETTINGS_ROW_DESCRIPTION_CLASS}>{studioT("studio.projects.configuration.memoryInAppData")}</p> : null}
        <CodevalancheStudioMemorySeen seen={data.seen} onAccept={pending ? null : version => void mutate({ action: "memory_seen", version })} /></div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <SearchField size="sm" className="w-full sm:w-56" value={fileSearch} onValueChange={setFileSearch}
          aria-label={studioT("studio.remaining.filterFiles2")} placeholder={studioT("studio.remaining.filterFiles")} clearLabel={studioT("studio.componentCopy.clearSearch")} />
        {!pending && data.topics.length + (data.index ? 1 : 0) < data.limits.entries ? <Button type="button" variant="outline" size="sm"
          aria-label={studioT("studio.projects.configuration.newTopic")} title={studioT("studio.projects.configuration.newTopic")}
          onClick={() => void loadFile(null, "notes.md")}><Plus aria-hidden className="size-[var(--cv-icon)]" />{studioT("studio.boards.newShort")}</Button> : null}
      </div>
    </div>
      {!pending && data.index && indexMatches ? fileRow(data.index, "MEMORY.md") : null}
      {!pending && !data.index && !query ? <Button type="button" variant="outline" className="min-h-[var(--cv-control-lg)] w-full text-platform-body-lg sm:w-auto" onClick={() => void loadFile(null, "MEMORY.md")}>{studioT("studio.projects.configuration.newTopic")}: MEMORY.md</Button> : null}
    </div>
    <div className="space-y-3"><h3 className={SETTINGS_GROUP_TITLE_CLASS}>{studioT("studio.projects.configuration.topics")}</h3>
      {!data.topics.length && !query ? <EmptyState variant="inline" message={studioT("studio.projects.configuration.memoryEmpty")} /> : null}
      {!pending ? matchingTopics.map(topic => fileRow(topic, topic.name)) : null}
      {!pending && query && !indexMatches && !matchingTopics.length ? <EmptyState variant="inline" role="status" className="text-[var(--cv-fg-muted)]" message={studioT("studio.remaining.noFilesMatchQuery", { query: fileSearch.trim() })} /> : null}
    </div>
    {data.cliContext?.length ? <div className="space-y-3" data-testid="projects-memory-cli-context">
      {/* Sol 24 Nov 2026, item 6: what the agents' own Claude Code took in besides this memory, shown as it is. */}
      <div className="min-w-0 space-y-1"><h3 className={SETTINGS_GROUP_TITLE_CLASS}>{studioT("studio.projects.configuration.cliContext")}</h3>
        <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{studioT("studio.projects.configuration.cliContextDescription")}</p></div>
      {data.cliContext.map(entry => <div key={entry.path} data-how={entry.how} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-[var(--cv-border-subtle)] py-2">
        <div className="min-w-0 flex-1"><bdi className="block truncate">{entry.name}</bdi>
          <bdi dir="ltr" title={entry.path} className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{entry.path}</bdi></div>
        <span className="text-platform-caption text-[var(--cv-fg-muted)]">{studioT(entry.how === "loaded" ? "studio.projects.configuration.cliLoaded" : "studio.projects.configuration.cliRead")}
          {entry.updatedAt ? <> · {studioT("studio.core.updated")} <time dateTime={entry.updatedAt}>{formatCodevalancheDate(entry.updatedAt, getCodevalancheTimePresentation())}</time></> : null}</span>
      </div>)}
    </div> : null}
    {pending ? <BusyIndicator className="flex" label={studioT("studio.core.loading")} /> : null}
    {failureKey ? <p role="alert">{studioT(failureKey)}</p> : null}

  </div>
}
