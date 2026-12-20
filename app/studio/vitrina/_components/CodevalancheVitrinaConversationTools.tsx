"use client"

import { useState } from "react"
import { CodevalancheStudioError } from "../../_components/codevalancheStudioErrors.ts"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import type { PreparedConversationTransfer } from "@/lib/desktop/conversation-transfer/conversationTransferClient"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { createWebRemoteTranslator, resolveWebRemoteLocale } from "@/web-remote/localization"
import type { WebRemoteClientState } from "@/web-remote/client.mjs"
import { WebRemoteConversationView } from "@/web-remote/ui/WebRemoteConversationView"
import { WebRemotePairingView } from "@/web-remote/ui/WebRemotePairingView"
import { ConversationImportDialogView, translateConversationTransfer } from "../../_components/CodevalancheConversationTransfer"
import { CodevalancheStudioDiff, type CodevalancheStudioDiffMode } from "../../_components/CodevalancheStudioDiff"
import type { DiffLine } from "../../_components/codevalancheStudioDiffModel"
import { CodevalancheVitrinaWebRemoteAuthExample } from "./CodevalancheVitrinaWebRemoteAuthExample"

const SAMPLE_PATH = "src/checkout.ts"
const SAMPLE_ID = "vitrina-conversation"
const SAMPLE_DIFF: readonly DiffLine[] = [
  { type: "context", value: "export function total(items: Item[]) {" },
  { type: "remove", value: "  return items.length" },
  { type: "add", value: "  return items.reduce((sum, item) => sum + item.price, 0)" },
  { type: "context", value: "}" },
]

export function CodevalancheVitrinaConversationTools() {
  const { t } = useCodevalancheStudioLocalization()
  const [mode, setMode] = useState<CodevalancheStudioDiffMode>("unified")
  const [comment, setComment] = useState("")
  const [importOpen, setImportOpen] = useState(false)
  const [imported, setImported] = useState(false)
  async function prepareSample(file: File): Promise<PreparedConversationTransfer> {
    if (file.size > 8 * 1024 * 1024) throw new CodevalancheStudioError("conversation_transfer_file_too_large")
    const data: unknown = JSON.parse(await file.text())
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new CodevalancheStudioError("conversation_transfer_failed")
    const name = "title" in data && typeof data.title === "string" ? data.title.trim().slice(0, 240) : ""
    const title = name || translateConversationTransfer("studio.transfer.import")
    return {
      preview: { title, total: 0, pending: 0, messages: [], willCreateConversation: true },
      commit: async () => ({ conversationId: SAMPLE_ID, total: 0, pending: 0, imported: 0, createdConversation: true }),
    }
  }

  return <div className="grid min-w-0 items-start gap-3 lg:grid-cols-2">
    <Card className="grid min-w-0 gap-3 p-4" id="vitrina-diff" data-testid="vitrina-diff-comment" data-vitrina-example="CodevalancheStudioDiff">
      <h3 className="text-platform-label font-semibold" data-vitrina-example-title>{t("studio.panes.changes")}</h3>
      <CodevalancheStudioDiff path={SAMPLE_PATH} oldStart={1} newStart={1} lines={SAMPLE_DIFF} viewMode={{ value: mode, onChange: setMode }}
        onAddLineComment={async ({ body }) => { setComment(body); return true }} />
      {comment && <p role="status" className="break-words text-platform-caption">{comment}</p>}
    </Card>
    <Card className="grid min-w-0 justify-items-start gap-3 p-4" id="vitrina-conversation-transfer" data-vitrina-example="ConversationImportDialogView">
      <h3 className="text-platform-label font-semibold" data-vitrina-example-title>{translateConversationTransfer("studio.transfer.import")}</h3>
      <Button variant="outline" data-testid="vitrina-open-import" onClick={() => { setImported(false); setImportOpen(true) }}>
        {translateConversationTransfer("studio.transfer.import")}
      </Button>
      {importOpen && <ConversationImportDialogView workspaceName={t("studio.core.tasks")} prepare={prepareSample}
        onClose={() => setImportOpen(false)} onOpenConversation={() => setImported(true)} />}
      {imported && <p role="status" className="text-platform-caption">{translateConversationTransfer("studio.transfer.created")}</p>}
    </Card>
    <WebRemoteExample />
  </div>
}

function WebRemoteExample() {
  const { translator } = useCodevalancheStudioLocalization()
  const locale = resolveWebRemoteLocale(translator.locale)
  const t = createWebRemoteTranslator(locale)
  const [dialog, setDialog] = useState(false)
  const [pairing, setPairing] = useState<WebRemoteClientState>({ status: "unpaired" })
  const [selected, select] = useState<string | null>(SAMPLE_ID)
  const [draft, changeDraft] = useState("")
  const [messages, setMessages] = useState<{ id: string; role: "user"; body: string }[]>([])

  return <Card className="grid min-w-0 justify-items-start gap-3 p-4" id="vitrina-web-remote" data-vitrina-example="WebRemotePairingView WebRemoteConversationView">
    <h3 className="text-platform-label font-semibold" data-vitrina-example-title>{t("webRemote.title")}</h3>
    <CodevalancheVitrinaWebRemoteAuthExample t={t} />
    <Button variant="outline" data-testid="vitrina-open-web-remote-pairing" onClick={() => { setPairing({ status: "unpaired" }); setDialog(true) }}>
      {t("webRemote.pairBrowser")}
    </Button>
    {dialog && <WebRemotePairingView state={pairing} busy={false} t={t}
      pair={async () => setPairing({ status: "matching", matchingCode: "482917" })}
      confirm={async () => { setPairing({ status: "connected" }); setDialog(false) }}
      cancel={async () => { setPairing({ status: "unpaired" }); setDialog(false) }}
      actions={pairing.status === "unpaired" ? <Button variant="secondary" type="button" onClick={() => setDialog(false)}>{t("webRemote.cancel")}</Button> : undefined} />}
    {pairing.status === "connected" && <div className="h-96 w-full min-w-0" data-testid="vitrina-web-remote-conversation">
      <WebRemoteConversationView t={t} locale={locale} draft={draft} changeDraft={changeDraft} selectedId={selected} select={select}
        options={{ defaultModelId: "codex:sample", workspaces: [{ id: "sample", name: t("webRemote.title"), rootDir: "" }], conversations: [
          { id: SAMPLE_ID, workspaceId: "sample", title: t("webRemote.conversations"), modelId: "codex:sample", permissionMode: ":read-only", messages },
        ] }} busy={false} uncertain={false} retry={async () => {}}
        send={async () => {
          const body = draft.trim()
          if (!body) return
          setMessages(current => [...current, { id: String(current.length + 1), role: "user", body }])
          changeDraft("")
        }} />
    </div>}
  </Card>
}
