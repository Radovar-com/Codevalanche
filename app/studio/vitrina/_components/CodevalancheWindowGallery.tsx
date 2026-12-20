"use client"

import { useEffect, useRef, useState } from "react"

import { AnchoredPopover, PropertyList } from "@/components/ui/anchored-popover"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Ellipsis, Info, Trash2 } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

import { CodevalancheComputerUsePipSurface } from "../../_components/CodevalancheComputerUsePipSurface"
import { CodevalancheQuickAskSurface } from "../../_components/CodevalancheQuickAskSurface"
import { CodevalancheStudioChatAttachmentPreviewDialog } from "../../_components/CodevalancheStudioChatAttachmentPreviewDialog"
import { CodevalancheStudioArtifactsPane } from "../../_components/CodevalancheStudioArtifactsPane"
import { CodevalancheStudioPaneBar } from "../../_components/CodevalancheStudioPaneBar"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTitle } from "../../_components/CodevalancheStudioPaneChrome"
import { CodevalancheStudioPaneHost } from "../../_components/CodevalancheStudioPaneHost"
import { CodevalancheStudioPaneWorkspace } from "../../_components/CodevalancheStudioPaneWorkspace"
import { createCodevalancheStudioConversationPaneStore } from "../../_components/codevalancheStudioConversationPanes"
import { CODEVALANCHE_STUDIO_PANE_REGISTRY } from "../../_components/codevalancheStudioPaneRegistry"
import { useCodevalancheStudioPanes } from "../../_components/useCodevalancheStudioPanes"
import { vitrinaWindowCopy } from "./codevalancheVitrinaWindowCopy"

const SAMPLE_FILE = "README.md"
const SAMPLE_PANE_BADGES = { changedFileCount: null, terminalBusy: false, sideChatUnread: false }
const HIDDEN_SAMPLE_PANES = CODEVALANCHE_STUDIO_PANE_REGISTRY.map(entry => entry.kind)
  .filter(kind => kind !== "files" && kind !== "artifacts")
const CONFIRMATION_DELAY_MS = 1500

function ModalExamples({ description }: { description: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const documentText = SAMPLE_FILE + "\n\n" + description
  const previewLabel = t("studio.message.attachmentPreview", { name: SAMPLE_FILE })

  return (
    <Card className="flex flex-wrap items-center gap-2">
      <Dialog>
        <DialogTrigger asChild>
          <Button variant="outline" data-testid="vitrina-window-modal-open">{t("studio.core.openPath")}</Button>
        </DialogTrigger>
        <DialogContent closeLabel={t("studio.core.close")} data-testid="vitrina-window-modal">
          <DialogHeader>
            <DialogTitle>{t("studio.core.openPath")}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <Input data-testid="vitrina-window-modal-input" aria-label={t("studio.core.openPath")} defaultValue={SAMPLE_FILE} />
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">{t("studio.core.cancel")}</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Button variant="outline" onClick={() => setFullscreenOpen(true)} data-testid="vitrina-window-fullscreen-open">{previewLabel}</Button>
      {fullscreenOpen ? <CodevalancheStudioChatAttachmentPreviewDialog
        attachment={{ fileName: SAMPLE_FILE, mimeType: "text/plain", kind: "document", sizeBytes: new TextEncoder().encode(documentText).byteLength, previewText: documentText }}
        onClose={() => setFullscreenOpen(false)}
        onAdjustZoom={() => {}}
        zoom={1}
        zoomPercent={100}
      /> : null}
    </Card>
  )
}

function AnchoredExamples() {
  const { t } = useCodevalancheStudioLocalization()
  const [mode, setMode] = useState<"code" | "markdown">("code")
  const modeLabel = t(mode === "code" ? "studio.artifacts.code" : "studio.artifacts.markdown")
  const viewLabel = t("studio.artifacts.view")
  const detailsLabel = t("studio.runCard.changes.details")

  return (
    <Card className="flex flex-wrap items-center gap-2">
      <AnchoredPopover
        label={detailsLabel}
        side="bottom"
        testId="vitrina-window-popover"
        className="p-3"
        content={<PropertyList rows={[
          { id: "file", name: t("studio.panes.files"), value: SAMPLE_FILE, mono: true },
          { id: "view", name: viewLabel, value: modeLabel },
        ]} />}
      >
        <Button variant="outline" data-testid="vitrina-window-popover-open"><Info aria-hidden="true" />{detailsLabel}</Button>
      </AnchoredPopover>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" data-testid="vitrina-window-menu-open"><Ellipsis aria-hidden="true" />{viewLabel}</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuRadioGroup value={mode} onValueChange={value => {
            if (value === "code" || value === "markdown") setMode(value)
          }}>
            <DropdownMenuRadioItem value="code">{t("studio.artifacts.code")}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="markdown">{t("studio.artifacts.markdown")}</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <output data-testid="vitrina-window-menu-choice" className="text-platform-caption text-[var(--cv-fg-muted)]">{modeLabel}</output>
    </Card>
  )
}

function ConfirmationExample({ copy }: { copy: ReturnType<typeof vitrinaWindowCopy> }) {
  const { t } = useCodevalancheStudioLocalization()
  const [outcome, setOutcome] = useState<"success" | "retry">("success")
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [completed, setCompleted] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current)
  }, [])

  function confirm() {
    if (timer.current !== null) return
    const willFail = outcome === "retry" && !error
    setPending(true)
    setError(null)
    timer.current = setTimeout(() => {
      timer.current = null
      setPending(false)
      if (willFail) setError(copy.failed)
      else {
        setOpen(false)
        setCompleted(true)
      }
    }, CONFIRMATION_DELAY_MS)
  }

  return (
    <Card className="flex flex-wrap items-center gap-3">
      <SegmentedControl value={outcome} onValueChange={setOutcome} ariaLabel={copy.scenario} options={[
        { value: "success", label: copy.succeeds },
        { value: "retry", label: copy.retry },
      ]} />
      <Button variant="outline" data-testid="vitrina-window-confirm-open" onClick={() => {
        setCompleted(false)
        setError(null)
        setOpen(true)
      }}><Trash2 aria-hidden="true" />{t("studio.files.delete")}</Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t("studio.files.deleteTitle")}
        objectName={SAMPLE_FILE}
        description={copy.description}
        confirmLabel={t("studio.files.delete")}
        pendingLabel={t("studio.files.deleting")}
        cancelLabel={t("studio.core.cancel")}
        isPending={pending}
        error={error}
        onConfirm={confirm}
        testId="vitrina-window-confirmation"
      />
      <p role="status" data-testid="vitrina-window-confirmation-result" className="m-0 text-platform-caption text-[var(--cv-fg-muted)]">{completed ? copy.completed : ""}</p>
    </Card>
  )
}

function DockExample({ description }: { description: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const focusFallback = useRef<HTMLDivElement | null>(null)
  const [store] = useState(() => createCodevalancheStudioConversationPaneStore({
    storage: () => null,
    announce: () => {},
  }))
  const panes = useCodevalancheStudioPanes({
    workspaceId: "vitrina",
    conversationId: "window-gallery",
    composerHostRef: focusFallback,
    unofferedKinds: HIDDEN_SAMPLE_PANES,
    store,
  })

  return (
    <Card className="grid h-[calc(var(--cv-control-lg)*8)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden" data-testid="vitrina-window-pane">
      <h3 className="m-0 text-platform-body font-medium">{t("studio.panes.bar")}</h3>
      <CodevalancheStudioPaneWorkspace
        panes={panes}
        sidebarCollapsed={false}
        frame="task"
        bar={<CodevalancheStudioPaneBar openKinds={panes.openKinds} onToggle={panes.toggle} badges={SAMPLE_PANE_BADGES} unofferedKinds={HIDDEN_SAMPLE_PANES} />}
      >
        <div ref={focusFallback} tabIndex={-1} className="p-4">
          <p className="m-0 text-platform-caption text-[var(--cv-fg-muted)]">{description}</p>
        </div>
      </CodevalancheStudioPaneWorkspace>
      <CodevalancheStudioPaneHost panes={panes} renderPane={(kind, { name, controls }) =>
        kind === "artifacts"
          ? <CodevalancheStudioArtifactsPane controls={controls} />
          : <>
            <CodevalancheStudioPaneHeader controls={controls}><CodevalancheStudioPaneTitle>{name}</CodevalancheStudioPaneTitle></CodevalancheStudioPaneHeader>
            <div tabIndex={0} className="p-4">
              <p className="m-0 font-mono text-platform-caption">{SAMPLE_FILE}</p>
              <p className="mt-2 text-platform-body text-[var(--cv-fg-muted)]">{description}</p>
            </div>
          </>
      } />
    </Card>
  )
}

function ComputerUseExample({ imageUrl }: { imageUrl?: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const [state, setState] = useState<"waiting" | "observed" | "stopped">("waiting")
  const title = t("studio.core.computerUse")
  const status = t(state === "observed" ? "studio.computerUsePip.latestScreenshot"
    : state === "stopped" ? "studio.computerUsePip.stopped" : "studio.computerUsePip.waiting")
  const preview = state === "observed" && imageUrl
    ? { imageUrl, sessionTitle: title, observationId: "vitrina-observation", capturedAtMs: Date.UTC(2026, 0, 1) }
    : null
  return <Card id="vitrina-computer-use-pip" data-testid="vitrina-computer-use-pip" data-vitrina-example="CodevalancheComputerUsePipSurface"
    className="grid min-w-0 gap-3 p-4">
    <h3 className="text-platform-label font-semibold" data-vitrina-example-title>{title}</h3>
    {imageUrl && <div className="flex flex-wrap gap-2">
      {state !== "waiting" && <Button variant="outline" size="sm" onClick={() => setState("waiting")}>{t("studio.computerUsePip.waiting")}</Button>}
      {state !== "observed" && <Button variant="outline" size="sm" onClick={() => setState("observed")}>{t("studio.computerUsePip.latestScreenshot")}</Button>}
    </div>}
    <div className="h-48 overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)]">
      <CodevalancheComputerUsePipSurface preview={preview} status={status} captureAge={preview ? "00:30" : null} onStop={() => setState("stopped")} />
    </div>
  </Card>
}

function QuickAskExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [open, setOpen] = useState(true)
  const [submitted, setSubmitted] = useState("")
  const label = t("studio.quickAsk.label")
  return <Card id="vitrina-quick-ask" data-testid="vitrina-quick-ask" data-vitrina-example="CodevalancheQuickAskSurface"
    className="grid min-w-0 items-start gap-2 p-4">
    <h3 className="sr-only" data-vitrina-example-title>{label}</h3>
    {open ? <CodevalancheQuickAskSurface className="h-44 w-full" onSubmit={setSubmitted} onDismiss={() => setOpen(false)} />
      : <Button variant="outline" className="justify-self-start" onClick={() => setOpen(true)}>{label}</Button>}
    {submitted && <p role="status" className="break-words text-platform-caption">{submitted}</p>}
  </Card>
}

export function CodevalancheWindowGallery({ imageUrl }: { imageUrl?: string } = {}) {
  const { translator } = useCodevalancheStudioLocalization()
  const copy = vitrinaWindowCopy(translator.locale)

  return (
    <section id="windows" aria-labelledby="vitrina-windows-title" className="grid scroll-mt-[calc(var(--cv-control-lg)*2)] gap-4">
      <h2 id="vitrina-windows-title" className="text-platform-heading font-semibold">{copy.title}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <ModalExamples description={copy.description} />
        <AnchoredExamples />
      </div>
      <ConfirmationExample copy={copy} />
      <DockExample description={copy.description} />
      <div className="grid min-w-0 items-start gap-3 lg:grid-cols-2">
        <QuickAskExample />
        <ComputerUseExample imageUrl={imageUrl} />
      </div>
    </section>
  )
}
