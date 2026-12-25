"use client"

import { codevalancheSettingsInlineEscape } from "@/app/studio/settings/_components/codevalancheSettingsInlineEscape"
import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/screen-states"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Monitor } from "@/components/ui/icons"
import { Input } from "@/components/ui/input"
import { StatusPill } from "@/components/ui/status"
import {
  codevalancheRemotePcConnectErrorKey,
  codevalancheRemotePcStateKey,
  codevalancheRemotePcLoadTone,
  codevalancheRemotePcTone,
  isCodevalancheRemotePcLoadStale,
  readCodevalancheRemotePcLoad,
  type CodevalancheRemotePcLoad,
  type CodevalancheRemotePcRow,
} from "@/lib/desktop/codevalancheRemotePcs"
import { isCodevalancheRemotePcName } from "@/lib/desktop/host-contract/codevalancheDesktopHostRemotePcsSchemas"
import { formatCodevalancheBytes } from "@/lib/localization/codevalancheDisplayFormat"
import {
  formatCodevalancheSettingsRelativeTime,
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization"
import { asCodevalancheSettingsTranslationKey as settingsKey } from "@/lib/localization/codevalancheSettingsTranslationKey"
import { SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"

/**
 * Calculatoare (several PCs, part 4, 18 Dec 2026): the other computers this
 * PC is a client of, one row each, and the paste-a-key flow. Pure views: the
 * section (`CodevalancheRemotePcsSection`) and Vitrina feed them.
 *
 * Every word is localized; no id, key or error code reaches the screen.
 * Controls that cannot be used right now are hidden, never disabled.
 */

/** The state's words; states that name the other PC get its name. */
export function describeCodevalancheRemotePcState(row: CodevalancheRemotePcRow): string {
  return settingsT(settingsKey(codevalancheRemotePcStateKey(row.state)), { name: row.name })
}

/** "Busy" / "Overloaded", or nothing when the other PC is at ease. */
function loadWord(load: CodevalancheRemotePcLoad): string | null {
  if (load.overall === "severe") return settingsT("settings.remotePcs.load.overloaded")
  if (load.overall === "elevated") return settingsT("settings.remotePcs.load.busy")
  return null
}

/**
 * The load chip and its details: nothing at ease, "Busy" or
 * "Overloaded" otherwise; on the row, CPU %, free memory and the heaviest
 * work. A snapshot older than 15 s shows "—" with its age, never old numbers
 * as if current.
 */
export function CodevalancheRemotePcLoadChip({ load, now, compact = false }: {
  load: CodevalancheRemotePcLoad
  now: number
  /** The sidebar picker shows the chip only. */
  compact?: boolean
}) {
  const stale = isCodevalancheRemotePcLoadStale(load, now)
  const word = stale ? null : loadWord(load)
  const chip = word ? (
    <StatusPill tone={codevalancheRemotePcLoadTone(load)} data-load={load.overall}>{word}</StatusPill>
  ) : null
  if (compact) return chip
  const cpu = stale ? "—" : settingsT("settings.remotePcs.load.cpu", { percent: String(Math.round(load.cpuPercent)) })
  const memory = stale ? "—" : settingsT("settings.remotePcs.load.memoryFree", { amount: formatCodevalancheBytes(load.memoryAvailableBytes) })
  return (
    // Separate items in one wrapping row: a gap, never a separator left at a line end.
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="codevalanche-remote-pc-load" data-stale={stale ? "true" : undefined}>
      {chip}
      <span className="tabular-nums">{cpu}</span>
      <span className="tabular-nums">{memory}</span>
      {!stale && load.heaviest ? (
        <span className="min-w-0 truncate">{settingsT("settings.remotePcs.load.heaviest", { name: load.heaviest })}</span>
      ) : null}
      {stale ? <span>{settingsT("settings.remotePcs.load.updatedAgo", { time: formatCodevalancheSettingsRelativeTime(load.receivedAt) })}</span> : null}
    </span>
  )
}

/** The four big digits both computers show while one waits for the other. */
function CodevalancheRemotePcMatchNumber({ number }: { number: string }) {
  return (
    <span
      dir="ltr"
      aria-label={settingsT("settings.connections.matchNumberLabel")}
      data-testid="codevalanche-remote-pc-match-number"
      className="font-mono text-3xl font-semibold tabular-nums cv-match-number text-[var(--cv-fg)]"
    >
      {number}
    </span>
  )
}

function rowDetail(row: CodevalancheRemotePcRow): string | null {
  if (row.state === "connected") return settingsT(row.route === "internet" ? "settings.remotePcs.route.internet" : "settings.remotePcs.route.home")
  if (row.state === "offline" && row.lastSeenAt) {
    return settingsT("settings.remotePcs.lastSeen", { time: formatCodevalancheSettingsRelativeTime(row.lastSeenAt) })
  }
  return null
}

export function CodevalancheRemotePcList(input: {
  pcs: readonly CodevalancheRemotePcRow[]
  /** The clock the load ages are read against (a prop so tests and Vitrina hold it still). */
  now: number
  busy: boolean
  /** Resolves to an error sentence, or null once saved. */
  onRename: (pcId: string, name: string) => Promise<string | null>
  onForget: (pcId: string) => void
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renameWork, setRenameWork] = useState<"idle" | "saving">("idle")
  const saving = renameWork === "saving"
  const [confirming, setConfirming] = useState<CodevalancheRemotePcRow | null>(null)

  if (input.pcs.length === 0) {
    return <EmptyState variant="inline" className="text-platform-caption text-[var(--cv-fg-muted)]" testId="codevalanche-remote-pcs-empty" message={settingsT("settings.remotePcs.empty")} />
  }

  async function save(pcId: string) {
    const name = draft.trim()
    if (!isCodevalancheRemotePcName(name)) {
      setRenameError(settingsT("settings.connections.error.deviceNameInvalid"))
      return
    }
    setRenameWork("saving")
    try {
      const error = await input.onRename(pcId, name)
      if (error === null) setEditing(null)
      setRenameError(error)
    } finally {
      setRenameWork("idle")
    }
  }

  const actionsHidden = input.busy || saving
  return (
    <div data-testid="codevalanche-remote-pcs">
      {input.pcs.map((row) => {
        const renaming = editing === row.id
        const load = readCodevalancheRemotePcLoad(row)
        const detail = rowDetail(row)
        return (
          <div
            key={row.id}
            data-testid="codevalanche-remote-pc-row"
            data-state={row.state}
            className="border-b border-[var(--cv-border-subtle)] py-3 first:pt-0 last:border-0 last:pb-0"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 basis-48 items-start gap-2">
                <Monitor aria-hidden focusable={false} className={`${renaming ? "mt-2.5" : "mt-0.5"} size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]`} />
                <div className="min-w-0 flex-1">
                  {renaming ? (
                    <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); void save(row.id) }}>
                      <Input
                        autoFocus
                        value={draft}
                        maxLength={64}
                        aria-label={settingsT("settings.remotePcs.nameLabel")}
                        aria-invalid={renameError ? true : undefined}
                        onChange={(event) => { setDraft(event.target.value); setRenameError(null) }}
                        {...codevalancheSettingsInlineEscape()}
                        onKeyDown={(event) => { if (event.key === "Escape") setEditing(null) }}
                        className="min-w-0 flex-1 basis-40"
                      />
                      {saving ? null : (
                        <>
                          <Button type="submit" size="sm">{settingsT("common.save")}</Button>
                          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(null)}>{settingsT("common.cancel")}</Button>
                        </>
                      )}
                    </form>
                  ) : (
                    <div className={`truncate ${SETTINGS_ROW_LABEL_CLASS}`}>{row.name}</div>
                  )}
                  {renaming && renameError ? <p role="alert" className="mt-1 text-platform-caption text-[var(--cv-danger)]">{renameError}</p> : null}
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
                    <StatusPill tone={codevalancheRemotePcTone(row.state)} dot data-presence={row.state}>{describeCodevalancheRemotePcState(row)}</StatusPill>
                    {detail ? <span>{detail}</span> : null}
                  </div>
                  {load && row.state !== "waitingForApproval" ? (
                    <div className={`mt-1 text-platform-caption text-[var(--cv-fg-muted)] ${row.state === "connected" ? "" : "opacity-70"}`}>
                      <CodevalancheRemotePcLoadChip load={load} now={row.state === "connected" ? input.now : Number.POSITIVE_INFINITY} />
                    </div>
                  ) : null}
                </div>
              </div>
              {renaming || actionsHidden ? null : (
                <div className="flex shrink-0 flex-wrap justify-end gap-2">
                  {row.state === "removed" || row.state === "notApproved" ? null : (
                    <Button type="button" variant="outline" size="sm" onClick={() => { setEditing(row.id); setDraft(row.name); setRenameError(null) }}>
                      {settingsT("settings.remotePcs.rename")}
                    </Button>
                  )}
                  <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(row)}>
                    {settingsT("settings.remotePcs.remove")}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )
      })}
      {/* Removing is local: the other PC keeps this one in its list until it is revoked there, and the dialog says so. */}
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => { if (!open) setConfirming(null) }}
        title={settingsT("settings.remotePcs.removeTitle", { name: confirming?.name ?? "" })}
        description={settingsT("settings.remotePcs.removeDescription", { name: confirming?.name ?? "" })}
        confirmLabel={settingsT("settings.remotePcs.remove")}
        cancelLabel={settingsT("common.cancel")}
        isPending={input.busy}
        onConfirm={() => { if (confirming) input.onForget(confirming.id); setConfirming(null) }}
        testId="codevalanche-remote-pc-remove-confirm"
      />
    </div>
  )
}

export type CodevalancheRemotePcConnectPhase =
  | { readonly kind: "closed" }
  | { readonly kind: "paste"; readonly error: string | null; readonly working: boolean }
  | { readonly kind: "waiting"; readonly pc: CodevalancheRemotePcRow }
  | { readonly kind: "ended"; readonly pc: CodevalancheRemotePcRow }

/**
 * "Connect to a computer": one paste field, then "Waiting for approval on
 * {name}" with the big number both screens show, then the answer.
 */
export function CodevalancheRemotePcConnect(input: {
  phase: CodevalancheRemotePcConnectPhase
  onOpen: () => void
  onClose: () => void
  onSubmit: (key: string) => void
}) {
  const [key, setKey] = useState("")
  const phase = input.phase
  useEffect(() => { if (phase.kind === "closed") setKey("") }, [phase.kind])

  if (phase.kind === "closed") {
    return (
      <Button type="button" variant="outline" onClick={input.onOpen} data-testid="codevalanche-remote-pc-connect-open">
        {settingsT("settings.remotePcs.connect")}
      </Button>
    )
  }
  const panel = "rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-strong)] bg-[var(--cv-surface-raised)] p-4"
  if (phase.kind === "paste") {
    return (
      <form
        className={panel}
        data-testid="codevalanche-remote-pc-connect"
        onSubmit={(event) => { event.preventDefault(); if (!phase.working && key.trim()) input.onSubmit(key) }}
      >
        <label className="block text-platform-caption font-semibold text-[var(--cv-fg)]" htmlFor="codevalanche-remote-pc-key">
          {settingsT("settings.remotePcs.keyLabel")}
        </label>
        <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.remotePcs.keyHelp")}</p>
        <Input
          id="codevalanche-remote-pc-key"
          autoFocus
          dir="ltr"
          spellCheck={false}
          autoComplete="off"
          value={key}
          placeholder={settingsT("settings.remotePcs.keyPlaceholder")}
          aria-invalid={phase.error ? true : undefined}
          onChange={(event) => setKey(event.target.value)}
          {...codevalancheSettingsInlineEscape()}
          onKeyDown={(event) => { if (event.key === "Escape") input.onClose() }}
          className="mt-2 w-full font-mono"
        />
        {phase.error ? <p role="alert" className="mt-2 text-platform-caption text-[var(--cv-danger)]">{phase.error}</p> : null}
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          {phase.working ? (
            <p role="status" className="text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.remotePcs.connecting")}</p>
          ) : (
            <>
              <Button type="button" variant="outline" size="sm" onClick={input.onClose}>{settingsT("common.cancel")}</Button>
              {key.trim() ? <Button type="submit" size="sm">{settingsT("settings.remotePcs.connectAction")}</Button> : null}
            </>
          )}
        </div>
      </form>
    )
  }
  if (phase.kind === "waiting") {
    const number = phase.pc.state === "waitingForApproval" ? phase.pc.matchNumber : undefined
    return (
      <div className={panel} role="status" aria-live="polite" data-testid="codevalanche-remote-pc-waiting">
        <div className="text-platform-body font-semibold text-[var(--cv-fg)]">
          {settingsT("settings.remotePcs.waitingTitle", { name: phase.pc.name })}
        </div>
        {number ? <div className="mt-3"><CodevalancheRemotePcMatchNumber number={number} /></div> : null}
        <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.remotePcs.waitingCheck", { name: phase.pc.name })}</p>
        <div className="mt-3 flex justify-end">
          <Button type="button" variant="outline" size="sm" onClick={input.onClose}>{settingsT("settings.remotePcs.hide")}</Button>
        </div>
      </div>
    )
  }
  const connected = phase.pc.state === "connected"
  return (
    <div className={panel} role="status" aria-live="polite" data-testid="codevalanche-remote-pc-ended" data-state={phase.pc.state}>
      <div className={`text-platform-body font-semibold ${connected ? "text-[var(--cv-fg)]" : "text-[var(--cv-danger)]"}`}>
        {connected
          ? settingsT("settings.remotePcs.connectedTo", { name: phase.pc.name })
          : describeCodevalancheRemotePcState(phase.pc)}
      </div>
      <div className="mt-3 flex justify-end">
        <Button type="button" variant="outline" size="sm" onClick={input.onClose}>{settingsT("settings.remotePcs.done")}</Button>
      </div>
    </div>
  )
}

/** The sentence a failed paste is told with. */
export function describeCodevalancheRemotePcConnectError(error: string): string {
  return settingsT(settingsKey(codevalancheRemotePcConnectErrorKey(error)))
}
