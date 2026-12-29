"use client"

import { useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { showToast } from "@/components/ui/toast"
import { createConversationTransfer, type PreparedConversationTransfer, type TransferPreview, type TransferResult } from "@/lib/desktop/conversation-transfer/conversationTransferClient.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { translateCodevalancheSettings as commonT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
import { getCodevalancheLocalizationServerSnapshot, getCodevalancheLocalizationSnapshot } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef.ts"
import { formatCodevalancheDateTime } from "@/lib/localization/codevalancheTimeFormat.ts"
import { buildStudioConversationHref } from "./codevalancheStudioConversationData.ts"
import { mayLeaveStudioConversation } from "./codevalancheStudioLeaveConversation.ts"
import { codevalancheConversationMarkdownFileName, readCodevalancheConversationMarkdown } from "./codevalancheConversationMarkdownExport.ts"
import { studioFetch } from "@/lib/client-runtime/studioRequest.ts"

const transfer = createConversationTransfer()

export function translateConversationTransfer(key: Extract<CodevalancheStudioLocaleKey, `studio.transfer.${string}`>) {
  const snapshot = typeof window === "undefined"
    ? getCodevalancheLocalizationServerSnapshot()
    : getCodevalancheLocalizationSnapshot()
  return snapshot.translator.t(key)
}

/** Downloads the conversation file; resolves null when done, else the sentence it showed as a toast (menu Export and /export). */
export async function downloadConversationTransfer(workspaceId: string, conversationId: string): Promise<string | null> {
  try {
    const file = await transfer.exportFile(workspaceId, conversationId)
    const url = URL.createObjectURL(file)
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = "codevalanche-conversation.json"
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return null
  } catch (error) {
    const code = error instanceof Error ? error.message : undefined
    const key = code === "conversation_transfer_active" ? "studio.transfer.active"
      : code === "conversation_transfer_unrepresentable" ? "studio.transfer.unrepresentable"
      : "studio.transfer.failed"
    const message = translateConversationTransfer(key)
    showToast({ kind: "error", message })
    return message
  }
}

/** f51 v2: downloads the conversation as Markdown, with the agent's steps and changed files; resolves null when done, else the sentence it showed. */
export async function downloadConversationMarkdown(workspaceId: string, conversationId: string, title: string): Promise<string | null> {
  const t = translateConversationTransfer
  try {
    const text = await readCodevalancheConversationMarkdown({
      workspaceId, conversationId, title,
      words: { you: t("studio.transfer.you"), agent: t("studio.transfer.agent"), coordinator: t("studio.transfer.coordinator"), steps: t("studio.transfer.steps"), stepsFailed: studioT("studio.steps.loadFailed"), changedFiles: t("studio.transfer.changedFiles") },
      fetchImpl: studioFetch,
    })
    const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }))
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = codevalancheConversationMarkdownFileName(title)
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return null
  } catch {
    const message = t("studio.transfer.failed")
    showToast({ kind: "error", message })
    return message
  }
}

export function ConversationTransferPreview({ preview }: { preview: TransferPreview }) {
  const t = translateConversationTransfer
  const presentation = getCodevalancheTimePresentation()
  const status = preview.total === 0
    ? t(preview.willCreateConversation ? "studio.transfer.willCreate" : "studio.transfer.exists")
    : `${t("studio.transfer.pending")}: ${preview.pending} / ${preview.total}`
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="text-sm font-semibold">{preview.title}</h3>
      {preview.incomplete ? <p role="status">{studioT("studio.remaining.partial")}</p> : null}
      <p role="status" className="text-platform-caption">{status}</p>
      {preview.messages.length > 0 ? (
        <ol role="list" aria-label={t("studio.transfer.pending")} className="max-h-48 overflow-auto divide-y text-platform-caption">
          {preview.messages.map((message, index) => {
            const role = t(message.role === "user" ? "studio.transfer.user" : "studio.transfer.assistant")
            const contents = [role, message.createdAt, message.title, message.body].join(" | ")
            return (
              <li key={index} aria-label={contents} className="py-2">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <span className="font-medium">{role}</span>
                  <time dateTime={message.createdAt}>{formatCodevalancheDateTime(message.createdAt, presentation, { seconds: true })}</time>
                </div>
                <div className="font-medium">{message.title}</div>
                <div className="whitespace-pre-wrap break-words">{message.body}</div>
              </li>
            )
          })}
        </ol>
      ) : null}
    </section>
  )
}

export function ConversationTransferReceipt({ result }: { result: TransferResult }) {
  const t = translateConversationTransfer
  const status = result.total === 0
    ? t(result.createdConversation ? "studio.transfer.created" : "studio.transfer.exists")
    : `${t("studio.transfer.imported")}: ${result.imported}`
  return <p role="status" className="text-platform-caption">{status}</p>
}

export function CodevalancheConversationImportDialog(props: {
  workspaceId: string
  workspaceName: string
  onClose: () => void
}) {
  const router = useRouter()
  return <ConversationImportDialogView workspaceName={props.workspaceName} onClose={props.onClose}
    prepare={file => transfer.preview(props.workspaceId, file)}
    onImported={() => router.refresh()}
    onOpenConversation={id => { if (mayLeaveStudioConversation()) router.push(buildStudioConversationHref(props.workspaceId, id)) }} />
}

export function ConversationImportDialogView({ workspaceName, onClose, prepare, onImported, onOpenConversation }: {
  workspaceName: string
  onClose: () => void
  prepare: (file: File) => Promise<PreparedConversationTransfer>
  onImported?: () => void
  onOpenConversation: (id: string) => void
}) {
  const t = translateConversationTransfer
  const picker = useRef<HTMLInputElement>(null)
  const [prepared, setPrepared] = useState<PreparedConversationTransfer>()
  const [result, setResult] = useState<Awaited<ReturnType<PreparedConversationTransfer["commit"]>>>()
  const [phase, setPhase] = useState<"idle" | "preparing" | "importing" | "failed">("idle")
  const busy = phase === "preparing" || phase === "importing"

  async function choose(file: File) {
    setPhase("preparing")
    setPrepared(undefined)
    setResult(undefined)
    try {
      setPrepared(await prepare(file))
      setPhase("idle")
    } catch {
      setPhase("failed")
    }
  }

  async function commit() {
    if (!prepared || prepared.preview.incomplete || busy) return
    setPhase("importing")
    try {
      setResult(await prepared.commit())
      onImported?.()
      setPhase("idle")
    } catch {
      setPhase("failed")
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      <DialogContent closeLabel={commonT("common.close")} aria-busy={busy}>
        <DialogHeader>
          <DialogTitle>{t("studio.transfer.import")}</DialogTitle>
          <DialogDescription>{workspaceName}</DialogDescription>
        </DialogHeader>
        <Input variant="bare" ref={picker} type="file" accept=".json,application/json" hidden onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          if (file) void choose(file)
        }} />
        {busy ? <p role="status" className="text-platform-caption">{t("studio.transfer.working")}</p> : null}
        {phase === "failed" ? <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{t("studio.transfer.failed")}</p> : null}
        {prepared && !result ? <ConversationTransferPreview preview={prepared.preview} /> : null}
        {result ? <ConversationTransferReceipt result={result} /> : null}
        {!busy ? (
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => picker.current?.click()}>{t("studio.transfer.chooseFile")}</Button>
            {prepared && !prepared.preview.incomplete && !result ? <Button size="sm" onClick={() => void commit()}>{commonT("common.import")}</Button> : null}
            {result ? (
              <Button size="sm" onClick={() => {
                onOpenConversation(result.conversationId)
                onClose()
              }}>{t("studio.transfer.open")}</Button>
            ) : null}
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
