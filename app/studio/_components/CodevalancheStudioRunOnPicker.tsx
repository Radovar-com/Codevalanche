"use client"

import { useEffect, useMemo, useRef, useSyncExternalStore, type FormEvent } from "react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ChevronDown, Laptop, Sparkles } from "@/components/ui/icons"
import { showToast } from "@/components/ui/toast"
import {
  readCodevalancheRemotePcsClient,
  type CodevalancheDesktopHostRemotePcsStartAnswer,
  type CodevalancheRemotePcCannotRun,
  type CodevalancheRemotePcRow,
} from "@/lib/desktop/codevalancheRemotePcs"
import { useCodevalancheRemotePcs } from "@/lib/desktop/useCodevalancheRemotePcs"
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { CODEVALANCHE_REMOTE_PC_PLACED_KEYS, refreshCodevalancheStudioRemotePcCatalog } from "./CodevalancheStudioRemotePcViews"
import { adoptCodevalancheStudioRemoteRun } from "./codevalancheStudioRemotePcRuns"
import { openCodevalancheStudioRemoteConversation, selectCodevalancheStudioRemotePc } from "./codevalancheStudioRemotePcSelection"

/**
 * Several PCs, part 6 (18 Dec 2026): "Run on" for a NEW conversation. This PC
 * (the default), one of the other PCs, or Automatic (the least busy one that
 * has this project and model). A run sent elsewhere lives on as that PC's
 * conversation; with Automatic one plain line says where it went and why.
 * The choice is for this page only and starts as This PC.
 */

export type CodevalancheStudioRunOn = "thisPc" | "auto" | string

let runOn: CodevalancheStudioRunOn = "thisPc"
const listeners = new Set<() => void>()

function readCodevalancheStudioRunOn(): CodevalancheStudioRunOn {
  return runOn
}

function setCodevalancheStudioRunOn(next: CodevalancheStudioRunOn) {
  if (runOn === next) return
  runOn = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The choice as it stands, falling back to This PC when that PC is gone. */
export function useCodevalancheStudioRunOn(): { readonly available: boolean; readonly runOn: CodevalancheStudioRunOn; readonly pcs: readonly CodevalancheRemotePcRow[] } {
  const { enabled, pcs: all } = useCodevalancheRemotePcs()
  // Only a connected PC can take a run now; the others are not offered.
  const pcs = useMemo(() => all.filter((pc) => pc.state === "connected"), [all])
  const chosen = useSyncExternalStore(subscribe, readCodevalancheStudioRunOn, () => "thisPc")
  const available = enabled === true && pcs.length > 0
  const valid = chosen === "thisPc" || chosen === "auto" || pcs.some((pc) => pc.id === chosen)
  return { available, runOn: available && valid ? chosen : "thisPc", pcs }
}

/** The pure picker: Vitrina and tests draw it with sample rows (connected ones). */
export function CodevalancheStudioRunOnPickerView(input: {
  pcs: readonly CodevalancheRemotePcRow[]
  value: CodevalancheStudioRunOn
  onChange: (value: CodevalancheStudioRunOn) => void
}) {
  const chosen = input.pcs.find((pc) => pc.id === input.value)
  const label = input.value === "auto" ? settingsT("settings.remotePcs.runOn.automatic")
    : chosen ? chosen.name : settingsT("settings.remotePcs.thisPc")
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="codevalanche-run-on-picker"
          aria-label={`${settingsT("settings.remotePcs.runOn.label")}: ${label}`}
          className="h-[var(--cv-control-md)] max-w-56 shrink-0 gap-2 px-2 text-platform-label font-medium text-[var(--cv-fg-secondary)]"
        >
          {input.value === "auto" ? <Sparkles aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            : <Laptop aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />}
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown aria-hidden className="shrink-0 text-[var(--cv-fg-muted)]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56 max-w-80">
        <DropdownMenuLabel>{settingsT("settings.remotePcs.runOn.label")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={input.value} onValueChange={input.onChange}>
          <DropdownMenuRadioItem value="thisPc">{settingsT("settings.remotePcs.thisPc")}</DropdownMenuRadioItem>
          {input.pcs.map((pc) => (
            <DropdownMenuRadioItem key={pc.id} value={pc.id}>
              <span className="min-w-0 truncate">{pc.name}</span>
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuRadioItem value="auto">{settingsT("settings.remotePcs.runOn.automatic")}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** In the new-task shelf: nothing unless another PC is paired. */
export function CodevalancheStudioRunOnPicker() {
  const { available, runOn: value, pcs } = useCodevalancheStudioRunOn()
  if (!available) return null
  return <CodevalancheStudioRunOnPickerView pcs={pcs} value={value} onChange={setCodevalancheStudioRunOn} />
}

const CANNOT_RUN_KEYS: Record<CodevalancheRemotePcCannotRun, CodevalancheSettingsTranslationKey> = {
  notConnected: "settings.remotePcs.cannotRun.notConnected",
  noFreshLoad: "settings.remotePcs.cannotRun.noFreshLoad",
  busy: "settings.remotePcs.cannotRun.busy",
  noProject: "settings.remotePcs.cannotRun.noProject",
  noModel: "settings.remotePcs.cannotRun.noModel",
}

/** What the composer does after asking: send here, or it went elsewhere, or keep the text. */
type CodevalancheStudioRunElsewhereOutcome = "sendHere" | "sentElsewhere" | "keep"

/** The one sentence a result says, or null when it needs none. */
function describeCodevalancheStudioRunElsewhere(result: CodevalancheDesktopHostRemotePcsStartAnswer): { readonly kind: "success" | "notice" | "error"; readonly message: string } | null {
  if (result.ok) {
    if (result.ranOn === "thisPc") return { kind: "notice", message: settingsT(CODEVALANCHE_REMOTE_PC_PLACED_KEYS[result.reason]) }
    return { kind: "success", message: settingsT(CODEVALANCHE_REMOTE_PC_PLACED_KEYS[result.reason], { name: result.name }) }
  }
  if (result.error === "pc_cannot_run" && "why" in result) return { kind: "error", message: settingsT(CANNOT_RUN_KEYS[result.why], { name: result.name }) }
  if (result.error === "pc_command_unsent" && "name" in result) return { kind: "notice", message: settingsT("settings.remotePcs.startUnsure", { name: result.name }) }
  if (result.error === "pc_command_refused" && "name" in result) return { kind: "error", message: settingsT("settings.remotePcs.note.refused", { name: result.name }) }
  return { kind: "error", message: settingsT("settings.remotePcs.startFailed") }
}

/**
 * Send a new conversation's first message elsewhere. "sendHere": Automatic
 * chose this PC (the composer sends as usual); "sentElsewhere": it runs on the
 * other PC, which the sidebar now shows; "keep": it did not leave, the text
 * stays. One plain line says which, through a toast.
 */
async function runCodevalancheStudioElsewhere(input: {
  readonly target: CodevalancheStudioRunOn
  readonly projectRoot: string
  readonly modelId: string
  readonly text: string
  /** Whether this new task is still the one on screen: only then can its message be sent here. */
  readonly canSendHere: () => boolean
}): Promise<CodevalancheStudioRunElsewhereOutcome> {
  const client = readCodevalancheRemotePcsClient()
  if (!client) return "sendHere"
  const result = await client.startRun(input.target, input.projectRoot, input.modelId, input.text)
  const said = describeCodevalancheStudioRunElsewhere(result)
  if (result.ok && result.ranOn === "thisPc") {
    if (!input.canSendHere()) {
      showToast({ kind: "error", message: settingsT("settings.remotePcs.startFailed") })
      return "keep"
    }
    if (said) showToast({ kind: "notice", message: said.message })
    return "sendHere"
  }
  if (!result.ok) {
    if (said) showToast({ kind: said.kind, message: said.message })
    // An unsure first message may have started there: the text stays, so it is not lost either way.
    return "keep"
  }
  selectCodevalancheStudioRemotePc(result.pcId)
  await refreshCodevalancheStudioRemotePcCatalog(result.pcId)
  if (result.conversationId) {
    openCodevalancheStudioRemoteConversation(result.conversationId)
    adoptCodevalancheStudioRemoteRun({ client, refreshCatalog: refreshCodevalancheStudioRemotePcCatalog }, result.pcId, result.conversationId, {
      prompt: input.text, runId: result.runId, placed: result.reason,
    })
  } else if (said) {
    showToast({ kind: "success", message: said.message })
  }
  return "sentElsewhere"
}

/** What the composer already knows and the other PC needs. */
type RunOnComposer = {
  readonly chatInputRef: { readonly current: { readonly value: string } | null }
  readonly agentPrompt: string
  readonly pendingAttachments: readonly unknown[]
  readonly selectedWorkspace: { readonly rootDir?: string | null } | null
  readonly selectedChatModel?: { readonly id: string } | null
  readonly onChangeAgentPrompt: (prompt: string) => void
}

/**
 * The composer's submit with "Run on": a new conversation's first message goes
 * to the chosen PC (or where Automatic says) before anything is sent here.
 * Automatic choosing this PC submits the same form again, here. Attachments
 * and an imported task (`newTask` false) stay on this PC.
 */
export function useCodevalancheStudioRunOnSubmit(
  input: RunOnComposer,
  submitHere: (event: FormEvent<HTMLFormElement>) => unknown,
  newTask: boolean,
): (event: FormEvent<HTMLFormElement>) => void {
  const { runOn: target } = useCodevalancheStudioRunOn()
  const sendHereOnceRef = useRef(false)
  // The other PC is being asked: the same message must not start a second run.
  const askingRef = useRef(false)
  const latestRef = useRef({ input, newTask })
  useEffect(() => { latestRef.current = { input, newTask } })
  // Only a new task can go elsewhere. Anything else keeps the composer's own
  // submit as the form's handler: React reaches the run entry directly, and
  // the draft is read once, inside it, where a failed read cancels the native
  // navigation and keeps the words (P03).
  if (!newTask) return submitHere as (event: FormEvent<HTMLFormElement>) => void
  return (event) => {
    // The draft is read only when the message could leave this PC.
    const mayGoElsewhere = input.pendingAttachments.length === 0 && target !== "thisPc" && !sendHereOnceRef.current
    const text = mayGoElsewhere ? (input.chatInputRef.current?.value ?? input.agentPrompt).trim() : ""
    const projectRoot = input.selectedWorkspace?.rootDir ?? ""
    const modelId = input.selectedChatModel?.id ?? ""
    const elsewhere = mayGoElsewhere && !!text && !!projectRoot && !!modelId
    if (!elsewhere) {
      sendHereOnceRef.current = false
      void submitHere(event)
      return
    }
    event.preventDefault()
    if (askingRef.current) return
    askingRef.current = true
    const form = event.currentTarget
    void runCodevalancheStudioElsewhere({ target, projectRoot, modelId, text, canSendHere: () => {
      const now = latestRef.current
      return form.isConnected && now.newTask && now.input.selectedWorkspace?.rootDir === projectRoot
    } }).then((outcome) => {
      if (outcome === "sendHere") {
        sendHereOnceRef.current = true
        // A submit event, not requestSubmit(): the composer's own handler
        // takes it from here, and Chromium may skip a requestSubmit() that
        // follows an awaited call outside a user gesture.
        form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }))
      } else if (outcome === "sentElsewhere") {
        // Words typed while the other PC was asked stay.
        const now = latestRef.current.input
        if ((now.chatInputRef.current?.value ?? now.agentPrompt).trim() === text) now.onChangeAgentPrompt("")
      }
    }).finally(() => { askingRef.current = false })
  }
}
