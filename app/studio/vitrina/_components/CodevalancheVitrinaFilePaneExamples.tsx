"use client"

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"

import { CodevalancheStudioArtifactsView } from "@/app/studio/_components/CodevalancheStudioArtifactsPane"
import { CodeWorkspace } from "@/app/studio/_components/CodevalancheStudioCodeWorkspace"
import { getDefaultNewFilePath, type FileOperationKind } from "@/app/studio/_components/CodevalancheStudioCodeWorkspace.helpers"
import { CodevalancheStudioFilesPaneHeader } from "@/app/studio/_components/CodevalancheStudioFilesPaneHeader"
import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
import { CodevalancheStudioPaneControls } from "@/app/studio/_components/CodevalancheStudioPaneChrome"
import type { CodevalancheStudioPaneKind } from "@/app/studio/_components/codevalancheStudioPaneRegistry"
import type { CodevalancheStudioGitChange, CodevalancheStudioGitChangeGroup, CodevalancheStudioGitChangesSnapshot } from "@/app/studio/_components/codevalancheStudioGitChangesModel"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { TooltipProvider } from "@/components/ui/tooltip"
import { artifactKind, safeArtifactPath, type WorkspaceArtifact, type WorkspaceArtifactDocument } from "@/lib/codevalanche/workspace/workspaceArtifactsModel"
import { buildCodevalancheWorkspaceFileTemplate } from "@/lib/codevalanche/workspace/workspaceFileTemplates"
import type { CodevalancheGitBranchReadModel } from "@/lib/codevalanche/workspace/git/gitStatusWorktrees"
import type { CodevalancheWorkspaceTreeEntry, CodevalancheWorkspaceNewFileChoice } from "@/lib/codevalanche/workspace/workspaceSchemas"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const WORKSPACE_ID = "vitrina-pane-files"
const CONVERSATION_ID = "vitrina-conversation"
const DEMO_ROOT = "/vitrina"
const DEMO_DATE = "2026-11-26T12:00:00.000Z"
const SAMPLE_ACTION_MS = 450
const GIT_PATH = "README.md"
const MARKDOWN = "# Codevalanche Studio"
const TABLE = "File,Lines\nREADME.md,1\nreport.csv,3"
const PATCH = "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Codevalanche\n+" + MARKDOWN + "\n"
const DEMO_FILES: Readonly<Record<string, string>> = { "README.md": MARKDOWN, "report.csv": TABLE, "cover.bin": "" }

function waitForSampleAction() {
  return new Promise<void>(resolve => setTimeout(resolve, SAMPLE_ACTION_MS))
}

function FilesExample(input: { requestedPath: string | null; requestVersion: number; controls: ReactNode }) {
  const [files, setFiles] = useState(DEMO_FILES)
  const [tabs, setTabs] = useState<readonly string[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (saveTimer.current !== null) clearTimeout(saveTimer.current) }, [])
  const [filter, setFilter] = useState("")
  const [newPath, setNewPath] = useState<string>(getDefaultNewFilePath("route_page"))
  const [newTemplate, setNewTemplate] = useState<CodevalancheWorkspaceNewFileChoice>("route_page")
  const [newTitle, setNewTitle] = useState("")
  const [target, setTarget] = useState("")
  const [deleteText, setDeleteText] = useState("")
  const [discardAction, setDiscardAction] = useState<{ kind: "select" | "close"; path: string } | null>(null)

  const dirty = active !== null && draft !== files[active]
  const tree: CodevalancheWorkspaceTreeEntry[] = Object.keys(files).map(path => ({
    path, name: path.split("/").pop() || path, kind: "file", size: files[path].length,
  }))

  function open(path: string) {
    if (!(path in files)) return
    setTabs(current => current.includes(path) ? current : [...current, path])
    setActive(path)
    setDraft(files[path])
  }

  function close(path: string) {
    const nextTabs = tabs.filter(tab => tab !== path)
    if (active === path) {
      const next = nextTabs[tabs.indexOf(path)] ?? nextTabs.at(-1) ?? null
      setActive(next)
      setDraft(next ? files[next] : "")
    }
    setTabs(nextTabs)
  }

  function select(path: string) {
    if (path === active) return
    if (dirty) setDiscardAction({ kind: "select", path })
    else open(path)
  }

  const openRequested = useRef(select)
  openRequested.current = select
  useEffect(() => {
    if (input.requestedPath) openRequested.current(input.requestedPath)
  }, [input.requestVersion, input.requestedPath])

  function add(path: string, content: string) {
    const relative = safeArtifactPath(path.trim())
    if (!relative || relative in files) return null
    setFiles({ ...files, [relative]: content })
    setTabs([...tabs, relative])
    setActive(relative)
    setDraft(content)
    return relative
  }

  function save() {
    if (!active || saveTimer.current !== null) return
    const path = active
    const content = draft
    setSaving(true)
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null
      setFiles(current => Object.hasOwn(current, path) ? { ...current, [path]: content } : current)
      setSaving(false)
    }, SAMPLE_ACTION_MS)
  }

  async function runFileOperation(operation: FileOperationKind) {
    if (!active) return false
    const from = active
    const relative = add(target, draft)
    if (!relative) return false
    if (operation === "rename") {
      setFiles(current => Object.fromEntries(Object.entries(current).filter(([path]) => path !== from)))
      setTabs(current => current.filter(path => path !== from))
    }
    return true
  }

  async function deleteFile() {
    if (!active || active !== deleteText) return false
    const removing = active
    close(removing)
    setFiles(current => Object.fromEntries(Object.entries(current).filter(([path]) => path !== removing)))
    return true
  }

  return <>
    <CodevalancheStudioFilesPaneHeader name={t("studio.panes.files")} controls={input.controls} paths={tabs} activePath={active} dirty={dirty}
      onSelect={select} onClose={path => {
        if (path === active && dirty) setDiscardAction({ kind: "close", path })
        else close(path)
      }} />
    <div className="min-h-0 flex-1 overflow-hidden" data-testid="codevalanche-pane-files-body">
      <CodeWorkspace workspaceId={WORKSPACE_ID} workspaceName="Codevalanche" tree={tree} selectedPath={active} codeContent={draft}
        conflict={null} onResolveConflict={() => {}} draftRestored={false} draftPersistenceFailed={false} onDismissDraftNotice={() => {}}
        selectedFileUnsupported={active?.endsWith(".bin") ? { kind: "binary", sizeBytes: 0 } : null}
        isDirty={dirty} isSaving={saving} isCreatingFile={false} fileSearch={filter}
        fileOperationTargetPath={target} deleteConfirmation={deleteText} isRunningFileOperation={false}
        newFilePath={newPath} newFileTemplate={newTemplate} newFileTitle={newTitle}
        onSelectPath={select} onChangeContent={setDraft}
        onSave={save}
        onCreateFile={async event => {
          event.preventDefault()
          const content = buildCodevalancheWorkspaceFileTemplate({ path: newPath, templateId: newTemplate, title: newTitle, workspaceName: "Codevalanche" })
          if (!add(newPath, content)) return false
          setNewTitle("")
          return true
        }}
        onChangeFileSearch={setFilter} onChangeFileOperationTargetPath={setTarget} onChangeDeleteConfirmation={setDeleteText}
        onRunFileOperation={runFileOperation} onDeleteSelectedFile={deleteFile} onChangeNewFilePath={setNewPath}
        onChangeNewFileTemplate={template => { setNewTemplate(template); setNewPath(getDefaultNewFilePath(template)) }}
        onChangeNewFileTitle={setNewTitle}
      />
    </div>
    <ConfirmDialog open={discardAction !== null} onOpenChange={open => { if (!open) setDiscardAction(null) }}
      title={t("studio.files.discardTitle")} description={t("studio.files.discardDescription")} confirmLabel={t("studio.files.discardConfirm")}
      isPending={false} onConfirm={() => {
        if (discardAction?.kind === "close") close(discardAction.path)
        if (discardAction?.kind === "select") open(discardAction.path)
        setDiscardAction(null)
      }} />
  </>
}

const CHANGED_FILE: CodevalancheStudioGitChange = { path: GIT_PATH, indexStatus: ".", worktreeStatus: "M", renamedFrom: null }
const STAGED_FILE: CodevalancheStudioGitChange = { ...CHANGED_FILE, indexStatus: "M", worktreeStatus: "." }
const NEW_FILE: CodevalancheStudioGitChange = { path: "report.csv", indexStatus: "?", worktreeStatus: "?", renamedFrom: null }
const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567"
const DEMO_BRANCH = "docs/readme"
const DEMO_BRANCHES: CodevalancheGitBranchReadModel = {
  branches: [DEMO_BRANCH, "main"].map(name => ({
    refName: `refs/heads/${name}`, shortName: name, scope: "local", objectName: COMMIT_SHA,
    objectType: "commit", upstream: null, isHead: name === DEMO_BRANCH, committerDateIso: DEMO_DATE,
    subject: MARKDOWN.slice(2), checkedOutInWorktree: name === DEMO_BRANCH ? DEMO_ROOT : null,
  })),
  remoteBranches: [],
  tags: [],
  worktrees: [{ path: DEMO_ROOT, headOid: COMMIT_SHA, branch: `refs/heads/${DEMO_BRANCH}`,
    detached: false, bare: false, locked: null, prunable: null }],
}
const DEMO_COMMIT_FILES = {
  files: [{ path: GIT_PATH, originPath: null, added: 1, deleted: 1, binary: false }],
  filesChanged: 1, linesAdded: 1, linesDeleted: 1,
}

function createGitSampleTransport(): typeof fetch {
  let firstRead = true
  let revision = 0
  let paths: Record<CodevalancheStudioGitChangeGroup, readonly CodevalancheStudioGitChange[]> = { staged: [], unstaged: [CHANGED_FILE], untracked: [NEW_FILE] }
  const snapshot = (): CodevalancheStudioGitChangesSnapshot => ({
    repositoryRoot: DEMO_ROOT, headSha: COMMIT_SHA, branch: DEMO_BRANCH, ...paths, statusToken: String(revision), diffTotals: null,
  })
  const json = (body: object, status = 200) => Response.json(body, { status })

  return async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://vitrina.invalid")
    if (url.pathname === codevalancheRoutePath("/api/codevalanche/workspaces/:param/pull-requests", WORKSPACE_ID)) {
      return json({ ok: true, pullRequests: [] })
    }
    if (url.pathname !== codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", WORKSPACE_ID)) return json({ ok: false }, 404)
    await waitForSampleAction()
    const view = url.searchParams.get("view")
    if (view === "changes") {
      if (firstRead) { firstRead = false; return json({ ok: false }, 503) }
      return json({ ok: true, changes: snapshot() })
    }
    if (view === "branches") return json({ ok: true, branches: DEMO_BRANCHES })
    if (view === "branch-compare") return json({ ok: true, compare: { base: "main", mergeBase: COMMIT_SHA, ...DEMO_COMMIT_FILES } })
    if (view === "history") return json({ ok: true, history: [{ sha: COMMIT_SHA, createdAt: DEMO_DATE, author: "Codevalanche", subject: MARKDOWN.slice(2) }] })
    if (view === "commit-files") return json({ ok: true, commit: { sha: COMMIT_SHA, ...DEMO_COMMIT_FILES } })
    if (view === "branch-diff" || view === "commit-diff") return json({ ok: true, diff: { patch: PATCH } })
    if (view === "diff") {
      const patch = url.searchParams.get("path") === GIT_PATH ? PATCH : "diff --git a/report.csv b/report.csv\n--- /dev/null\n+++ b/report.csv\n@@ -0,0 +1,3 @@\n+" + TABLE.split("\n").join("\n+") + "\n"
      return json({ ok: true, diff: { patch } })
    }
    if (options?.method !== "POST" || typeof options.body !== "string") return json({ ok: false }, 405)
    const action = JSON.parse(options.body) as { action?: string; paths?: string[]; statusToken?: string; message?: string; confirm?: boolean }
    if (action.statusToken !== String(revision)) return json({ ok: false, code: "status_stale" }, 409)
    const selected = new Set(action.paths ?? paths.staged.map(file => file.path))
    const withoutSelected = (group: CodevalancheStudioGitChangeGroup) => paths[group].filter(file => !selected.has(file.path))

    if (action.action === "stage") {
      const staged = [...paths.unstaged, ...paths.untracked].filter(file => selected.has(file.path))
        .map(file => file.path === GIT_PATH ? STAGED_FILE : { ...file, indexStatus: "A", worktreeStatus: "." })
      paths = { staged: [...withoutSelected("staged"), ...staged], unstaged: withoutSelected("unstaged"), untracked: withoutSelected("untracked") }
    } else if (action.action === "unstage") {
      const staged = paths.staged.filter(file => selected.has(file.path))
      paths = { staged: withoutSelected("staged"), unstaged: [...paths.unstaged, ...staged.filter(file => file.path === GIT_PATH).map(() => CHANGED_FILE)],
        untracked: [...paths.untracked, ...staged.filter(file => file.path !== GIT_PATH).map(() => NEW_FILE)] }
    } else if (action.action === "discard" && action.confirm) {
      paths = { ...paths, unstaged: withoutSelected("unstaged"), untracked: withoutSelected("untracked") }
    } else if (action.action === "commit" && action.message?.trim()) {
      paths = { staged: withoutSelected("staged"), unstaged: withoutSelected("unstaged"), untracked: withoutSelected("untracked") }
      revision += 1
      return json({ ok: true, changes: snapshot(), commit: { sha: "0123456789abcdef", message: action.message, committedPaths: [...selected] } })
    } else {
      return json({ ok: false }, 400)
    }

    revision += 1
    return json({ ok: true, changes: snapshot() })
  }
}

function ChangesExample({ controls }: { controls: ReactNode }) {
  const [transport] = useState(createGitSampleTransport)
  return <CodevalancheStudioGitChangesPanel workspaceId={WORKSPACE_ID} fetchImpl={transport} headerControls={controls} showPullRequests={false} />
}

const ARTIFACTS: WorkspaceArtifact[] = [
  { path: "README.md", conversationId: CONVERSATION_ID, agent: "codex", createdAt: DEMO_DATE, modifiedAt: DEMO_DATE, missing: false, size: MARKDOWN.length },
  { path: "report.csv", conversationId: "other", agent: "codex", createdAt: DEMO_DATE, modifiedAt: DEMO_DATE, missing: false, size: TABLE.length },
  { path: "draft.txt", conversationId: "other", agent: "codex", createdAt: DEMO_DATE, modifiedAt: null, missing: true, size: 0 },
]

function ArtifactsExample(input: { showInFiles(path: string): void; controls: ReactNode }) {
  const [selected, select] = useState<string | null>(null)
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set())
  const [file, setFile] = useState<WorkspaceArtifactDocument | null>(null)
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("ready")
  const [readAttempt, setReadAttempt] = useState(0)
  const markdownLoadFailed = useRef(false)
  const clipboard = useRef("")
  useEffect(() => {
    if (!selected) return
    const row = ARTIFACTS.find(item => item.path === selected)
    const kind = artifactKind(selected)
    if (!row || !kind) return
    const timer = setTimeout(() => {
      if (selected === "README.md" && !markdownLoadFailed.current) {
        markdownLoadFailed.current = true
        setPhase("error")
        return
      }
      setFile({ path: row.path, kind, title: row.path, missing: row.missing, modifiedAt: row.modifiedAt, content: DEMO_FILES[row.path] ?? null })
      setPhase("ready")
      setSeen(current => new Set([...current, selected]))
    }, SAMPLE_ACTION_MS)
    return () => clearTimeout(timer)
  }, [selected, readAttempt])

  return <CodevalancheStudioArtifactsView controls={input.controls} copyText={async value => { clipboard.current = value }} state={{
    workspaceId: WORKSPACE_ID, workspaceRoot: DEMO_ROOT, conversationId: CONVERSATION_ID, selected, documents: ARTIFACTS,
    file: file?.path === selected ? file : null, phase, error: false, canOpenExternally: false,
    refresh: () => { setPhase("loading"); setReadAttempt(current => current + 1) }, showList: () => select(null),
    open: path => { setFile(null); setPhase("loading"); select(path); setReadAttempt(current => current + 1) },
    isUnseen: path => !seen.has(path),
    onShowInFiles: path => { if (path in DEMO_FILES) input.showInFiles(path) },
    openDefault: async () => {},
    selectedOrigin: {}, pages: [], selectedPage: null, openPage: () => {}, openPageId: () => {},
  }} />
}

export function CodevalancheVitrinaPaneSample(input: {
  testId: string
  title: string
  kind: CodevalancheStudioPaneKind
  fixedHeight?: boolean
  visibleTitle?: boolean
  children: (controls: ReactNode) => ReactNode
}) {
  const [open, setOpen] = useState(true)
  const [maximized, setMaximized] = useState(false)
  const reopenRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { if (!open) reopenRef.current?.focus() }, [open])

  return <Card id={input.testId} data-vitrina-example padding="none"
    className={`flex min-w-0 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))] flex-col ${input.fixedHeight && open ? "h-[calc(var(--cv-control-lg)*10)] overflow-hidden" : ""} ${maximized ? "xl:col-span-2" : ""}`}
    data-testid={input.testId} data-vitrina-pane-maximized={maximized}>
    <h3 data-vitrina-example-title className={input.visibleTitle && open ? "px-3 py-2 text-platform-label font-semibold" : "sr-only"}>{input.title}</h3>
    {open ? input.children(<CodevalancheStudioPaneControls kind={input.kind} name={input.title} maximized={maximized}
      onToggleMaximized={() => setMaximized(current => !current)}
      onClose={() => { setMaximized(false); setOpen(false) }} />)
      : <Button variant="outline" size="sm" className="m-2 self-start" ref={reopenRef} data-testid={`${input.testId}-reopen`}
        onClick={() => setOpen(true)}>{input.title}</Button>}
  </Card>
}

export function CodevalancheVitrinaFilePaneExamples() {
  const [request, setRequest] = useState({ path: null as string | null, version: 0 })
  return <TooltipProvider>
    <CodevalancheVitrinaPaneSample kind="files" testId="vitrina-files-examples" title={t("studio.panes.files")} fixedHeight>
      {controls => <FilesExample controls={controls} requestedPath={request.path} requestVersion={request.version} />}
    </CodevalancheVitrinaPaneSample>
    <CodevalancheVitrinaPaneSample kind="changes" testId="vitrina-changes-examples" title={t("studio.panes.changes")} fixedHeight>
      {controls => <ChangesExample controls={controls} />}
    </CodevalancheVitrinaPaneSample>
    <CodevalancheVitrinaPaneSample kind="artifacts" testId="vitrina-artifacts-examples" title={t("studio.panes.artifacts")} fixedHeight>
      {controls => <ArtifactsExample controls={controls} showInFiles={path => {
      setRequest(current => ({ path, version: current.version + 1 }))
      }} />}
    </CodevalancheVitrinaPaneSample>
  </TooltipProvider>
}
