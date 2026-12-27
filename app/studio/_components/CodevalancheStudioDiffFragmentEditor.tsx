"use client"

import dynamic from "next/dynamic"
import { useEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from "react"
import { RefreshCw } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { BusyIndicator } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioPaneIconButton } from "./CodevalancheStudioPaneChrome.tsx"

import {
  digestCodevalancheStudioFileContentSha256,
  normalizeCodevalancheStudioEditorLineEndings,
  preserveCodevalancheStudioFileLineEndings,
} from "./CodevalancheStudioCodeWorkspace.helpers"
import type { StudioCodeEditorInput } from "./CodevalancheStudioCodeEditor"
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "./codevalancheStudioWorkspaceFilesEvent"
import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { readEditorFile } from "../../../lib/generated/contracts/workspace-routes/editor-file-replies.ts"
import { readGitFileDiff } from "../../../lib/codevalanche/workspace/git/readGitActions.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const StudioCodeEditor = dynamic<StudioCodeEditorInput>(() => import("./CodevalancheStudioCodeEditor"), { ssr: false })

type DiffWorkingFile = {
  workspaceId: string
  path: string
  onSaved: () => void
}

type GitWorkingPatch = { workingBlob: string; patch: string }

export type DiffEditableFragment = {
  header: string
  firstLine: number | null
  revealLine: number
  lines: string[]
  zeroContext?: GitWorkingPatch & { afterLine: number }
  deletedTail?: GitWorkingPatch & { bytes: string }
}

function locateFragment(content: string, fragment: DiffEditableFragment) {
  const parts = content.split(/(\r\n|\r|\n)/)
  const fileLines = Math.floor(parts.length / 2) + Number(parts.at(-1) !== "")
  let firstLine = fragment.firstLine
  let lineCount = fragment.lines.length
  if (firstLine === null) {
    const range = fragment.zeroContext
    if (!range || !Number.isSafeInteger(range.afterLine) || /\r(?!\n)/.test(content)) return null
    if (content === "" && range.afterLine === 0) {
      return { prefix: "", original: "", suffix: "", atFileEnd: true }
    }

    if (!fileLines || range.afterLine > fileLines) return null
    // Keep one real line in the editor: the line after the gap, or the last line at EOF.
    firstLine = Math.min(range.afterLine + 1, fileLines)
    lineCount = 1
  }

  const start = (firstLine - 1) * 2
  const end = start + lineCount * 2 - 1
  if (start < 0 || end > parts.length ||
    !fragment.lines.every((line, index) => parts[start + index * 2] === line)) return null

  return {
    prefix: parts.slice(0, start).join(""),
    original: parts.slice(start, end).join(""),
    suffix: parts.slice(end).join(""),
    atFileEnd: firstLine + lineCount - 1 === fileLines &&
      (fragment.zeroContext?.afterLine ?? fileLines) === fileLines,
  }
}

async function matchesWorkingBlob(content: string, objectId: string) {
  const encoder = new TextEncoder()
  const lfContent = content.replaceAll("\r\n", "\n")
  const algorithms = objectId.length > 40 ? ["SHA-256"] : ["SHA-1", "SHA-256"]
  for (const text of new Set([content, lfContent])) {
    const payload = encoder.encode(`blob ${encoder.encode(text).length}\0${text}`)
    for (const algorithm of algorithms) {
      const hash = await crypto.subtle.digest(algorithm, payload)
      const hex = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
      if (hex.startsWith(objectId)) return text === content ? "raw" : "normalized"
    }
  }
  return null
}

type ReadResult = {
  content: string
  initialValue: string
  fragment: NonNullable<ReturnType<typeof locateFragment>>
  deletedTailBytes?: string
}

function isExactReinsertion(value: string, loaded: ReadResult, tailBytes: string) {
  const tail = normalizeCodevalancheStudioEditorLineEndings(tailBytes)
  const beginning = loaded.content === "" ? "" : loaded.initialValue + "\n"
  return value === beginning + tail || (tail.endsWith("\n") && value === beginning + tail.slice(0, -1))
}

function CodevalancheStudioDiffFragmentEditor({ file, fragment, onClose, containerRef }: {
  file: DiffWorkingFile
  fragment: DiffEditableFragment
  onClose: () => void
  containerRef?: Ref<HTMLDivElement>
}) {
  const { t } = useCodevalancheStudioLocalization()
  const [loaded, setLoaded] = useState<ReadResult | null>(null)
  const [value, setValue] = useState("")
  const [failure, setFailure] = useState<"load" | "save" | "changed" | null>(null)
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const read = useRef<AbortController | null>(null)
  const workspaceUrl = codevalancheRoutePath("/api/codevalanche/workspaces/:param", file.workspaceId)
  const url = scopeCodevalancheAgentCopyUrl(`${workspaceUrl}/files`)

  useEffect(() => {
    const controller = new AbortController()
    read.current = controller

    async function load() {
      try {
        const response = await requestCodevalancheRoute(scopeCodevalancheAgentCopyUrl(`${workspaceUrl}/files?${new URLSearchParams({ path: file.path })}`), {
          cache: "no-store",
          signal: controller.signal,
        })
        const data = readEditorFile(await response.json(), response.status, file.path)
        if (controller.signal.aborted) return
        if (data?.state !== "text") {
          setFailure("load")
          return
        }

        // The panel only offers editing in the working folder, never in an agent copy.
        if (data.agentCopy !== null) {
          setFailure("changed")
          return
        }
        const found = locateFragment(data.content, fragment)
        if (found === null) {
          setFailure("changed")
          return
        }
        const range = fragment.firstLine === null ? fragment.zeroContext : undefined
        const tail = found.atFileEnd && (found.suffix || data.content === "") ? fragment.deletedTail : undefined
        const evidence = range ?? tail
        let deletedTailBytes: string | undefined
        if (evidence) {
          const match = await matchesWorkingBlob(data.content, evidence.workingBlob)
          if (controller.signal.aborted) return
          if (range && !match) {
            setFailure("changed")
            return
          }
          if (tail && match === "raw") deletedTailBytes = tail.bytes
          // Git conversion can change separators, but it preserves the absence of a final newline.
          if (tail && match === "normalized" && !tail.bytes.endsWith("\n")) {
            deletedTailBytes = tail.bytes.replace(/\r?\n/g, found.suffix)
          }
          if (range || deletedTailBytes !== undefined) {
            // Recheck the exact patch as Git can report an abbreviated object ID.
            const query = new URLSearchParams({
              view: "diff", group: "unstaged", path: file.path, ignoreWhitespace: "0",
            })
            const exact = await requestCodevalancheRoute(scopeCodevalancheAgentCopyUrl(`${workspaceUrl}/git?${query}`), {
              cache: "no-store", signal: controller.signal,
            })
            const refreshed = readGitFileDiff(await exact.json())
            if (controller.signal.aborted) return
            if (exact.status !== 200 || !refreshed.ok || refreshed.diff.patch !== evidence.patch ||
              refreshed.diff.binary || refreshed.diff.hunksShown === false ||
              refreshed.diff.whitespace?.ignoreWhitespace || refreshed.diff.whitespaceControl?.pressed) {
              setFailure("changed")
              return
            }
          }
        }
        const initialValue = normalizeCodevalancheStudioEditorLineEndings(found.original)
        setFailure(null)
        setValue(initialValue)
        setLoaded({ content: data.content, initialValue, fragment: found, deletedTailBytes })
      } catch {
        if (!controller.signal.aborted) setFailure("load")
      }
    }

    void load()
    return () => controller.abort()
  }, [url, workspaceUrl, file.path, fragment])

  const dirty = loaded !== null && value !== loaded.initialValue
  const canSave = dirty && !saving && (failure === null || failure === "save")

  async function save() {
    if (!loaded || !canSave || pending.current) return
    pending.current = true
    setSaving(true)
    setFailure(null)
    const signal = read.current?.signal

    try {
      const { prefix, original, suffix } = loaded.fragment
      const tail = loaded.deletedTailBytes
      let replacement: string
      if (tail !== undefined && isExactReinsertion(value, loaded, tail)) {
        replacement = original + suffix + tail
      } else {
        const addedLines = value.split("\n").length > loaded.initialValue.split("\n").length
        const nextSeparator = suffix.match(/^(\r\n|\r|\n)/)?.[0]
        const extendsFinalLine = addedLines && nextSeparator === suffix
        const lineEndings = /[\r\n]/.test(original) && !extendsFinalLine ? original : original +
          (nextSeparator ?? prefix.match(/(\r\n|\r|\n)$/)?.[0] ?? "")
        replacement = preserveCodevalancheStudioFileLineEndings(value, lineEndings) + suffix
      }
      const expectedPreviousContentSha256 = await digestCodevalancheStudioFileContentSha256(loaded.content)
      if (signal?.aborted) return
      const response = await requestCodevalancheRoute(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: file.path,
          content: prefix + replacement,
          expectedPreviousContentSha256,
        }),
      })
      if (!response.ok) {
        if (!signal?.aborted) setFailure(response.status === 409 ? "changed" : "save")
        return
      }
      dispatchCodevalancheStudioWorkspaceFilesChanged(file.workspaceId)
      if (!signal?.aborted) {
        onClose()
        file.onSaved()
      }
    } catch {
      if (!signal?.aborted) setFailure("save")
    } finally {
      pending.current = false
      if (!signal?.aborted) setSaving(false)
    }
  }

  return (
    <div ref={containerRef} className="border-b border-[var(--cv-border-subtle)]">
      <div className="flex min-h-10 flex-wrap items-center gap-2 px-3 text-xs">
        <bdi className="font-medium">{file.path}</bdi>
        <code>{fragment.header}</code>
        {!loaded && !failure ? <BusyIndicator size="sm" showLabel label={t("studio.core.loading")} /> : null}
        {saving ? <BusyIndicator size="sm" showLabel label={t("studio.controls.editor.saving")} /> : null}
        {canSave ? <Button type="button" size="sm" onClick={() => void save()}>
          {t("studio.controls.editor.save")}
        </Button> : null}
        {!saving ? <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          {t("studio.core.cancel")}
        </Button> : null}
      </div>
      {failure ? <p role="alert" className="px-3 py-2 text-xs text-[var(--cv-fg-secondary)]">
        {t(failure === "changed" ? "studio.files.error.changed" : failure === "save" ? "studio.files.saveFailed" : "studio.files.loadCurrentFailed")}
      </p> : null}
      {loaded ? <div className="flex h-48 min-h-0" inert={saving}>
        <StudioCodeEditor
          path={file.path}
          value={value}
          ariaLabel={t("studio.controls.editor.codeEditorFor", { path: file.path })}
          onChange={setValue}
          onSave={() => void save()}
          canSave={canSave}
          reveal={{ lineNumber: fragment.revealLine, nonce: 1 }}
        />
      </div> : null}
    </div>
  )
}

export function CodevalancheStudioGitChangesRefreshButton(input: {
  readonly busy: boolean
  readonly loading: boolean
  readonly fragmentEditorRef: RefObject<HTMLDivElement | null>
  readonly onRefresh: () => void
}) {
  const editorBeforeRefreshFocus = useRef<HTMLElement | null>(null)
  if (input.busy) return null
  const isFragmentInput = (element: EventTarget | null): element is HTMLElement =>
    element instanceof HTMLElement && element.isContentEditable && input.fragmentEditorRef.current?.contains(element) === true
  return (
    <CodevalancheStudioPaneIconButton
      label={studioT("studio.core.refresh")}
      testId="git-changes-refresh"
      onFocus={event => {
        editorBeforeRefreshFocus.current = isFragmentInput(event.relatedTarget) ? event.relatedTarget : null
      }}
      onBlur={() => { editorBeforeRefreshFocus.current = null }}
      onMouseDown={event => {
        if (event.button !== 0) return
        if (isFragmentInput(event.currentTarget.ownerDocument.activeElement)) {
          event.preventDefault()
          return
        }
        // Chromium UI Automation focuses the button before sending an uncounted mousedown.
        // Keyboard activation sends only click, and an ordinary mousedown has a click count.
        const editor = editorBeforeRefreshFocus.current
        if (event.isTrusted && event.detail === 0 && isFragmentInput(editor)) {
          event.preventDefault()
          editor.focus({ preventScroll: true })
        }
      }}
      onClick={() => {
        editorBeforeRefreshFocus.current = null
        input.onRefresh()
      }}
    >
      <RefreshCw aria-hidden className={"size-[var(--cv-icon)]" + (input.loading ? " motion-safe:animate-spin" : "")} />
    </CodevalancheStudioPaneIconButton>
  )
}

export function CodevalancheStudioEditableGitChangesDiff({ workingFile, editorRef, renderDiff }: {
  workingFile?: DiffWorkingFile
  editorRef: Ref<HTMLDivElement>
  renderDiff: (onEditHunk: ((fragment: DiffEditableFragment) => void) | undefined) => ReactNode
}) {
  const [edit, setEdit] = useState<{ file: DiffWorkingFile; fragment: DiffEditableFragment } | null>(null)
  return <>
    {edit ? <CodevalancheStudioDiffFragmentEditor
      file={edit.file}
      fragment={edit.fragment}
      onClose={() => setEdit(null)}
      containerRef={editorRef}
    /> : null}
    {renderDiff(!edit && workingFile ? fragment => setEdit({ file: workingFile, fragment }) : undefined)}
  </>
}
