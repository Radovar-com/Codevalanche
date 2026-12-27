"use client"

/**
 * Local Models, Astra 91: one row of "Your models", built to the approved
 * mockup in docs/mockups/modele-locale/. Name and use, size, one state, at
 * most one button, and a ⋯ menu that lists only what this model can do now.
 * Nothing on the row is drawn disabled: a working button says so with a
 * spinner and ignores a second click, and a control that cannot act is not
 * drawn.
 */

import { useState } from "react"
import { Ellipsis as MoreHorizontal, Trash2, type IconComponent } from "@/components/ui/icons"

import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { cn } from "@/lib/utils"
import type { CodevalancheLocalAiRowTone } from "./codevalancheDesktopLocalAiLibraryModel"

const DOT_TONE: Record<CodevalancheLocalAiRowTone, string> = {
  running: "bg-[var(--cv-success)]",
  ready: "bg-[var(--cv-accent)]",
  working: "bg-[var(--cv-warning)]",
  attention: "bg-[var(--cv-danger)]",
  muted: "bg-[var(--cv-fg-muted)]",
}

export type CodevalancheLocalAiLibraryRowMenuItem = {
  readonly id: string
  readonly label: string
  readonly icon: IconComponent
  readonly onSelect: () => void
  readonly testId?: string
}

export function CodevalancheDesktopLocalAiLibraryRow(input: {
  readonly testId: string
  readonly name: string
  readonly use: string
  readonly size: string | null
  readonly state: string
  readonly tone: CodevalancheLocalAiRowTone
  /** One plain sentence under the row when something needs explaining. */
  readonly note?: string | null
  /** Local AI's own text behind a note it could not put in plain words (tooltip). */
  readonly noteDetail?: string | null
  readonly primary: {
    readonly label: string
    readonly emphasis: "primary" | "secondary"
    readonly pending: boolean
    readonly onClick: () => void
    readonly testId?: string
  } | null
  readonly menu: readonly CodevalancheLocalAiLibraryRowMenuItem[]
  /** Remove sits last in the menu and always asks first. */
  readonly remove?: {
    readonly objectName: string
    readonly onConfirm: () => Promise<{ readonly ok: boolean; readonly error?: string | null }>
  } | null
}) {
  const [removePhase, setRemovePhase] = useState<"closed" | "confirming" | "removing">("closed")
  const confirmRemoveOpen = removePhase !== "closed"
  const removePending = removePhase === "removing"
  const [removeError, setRemoveError] = useState<string | null>(null)
  const primary = input.primary
  const hasMenu = input.menu.length > 0 || Boolean(input.remove)

  function setRemoveConfirmationOpen(open: boolean) {
    const nextPhase = open ? "confirming" : "closed"
    setRemovePhase((current) => current === "removing" ? current : nextPhase)
  }

  async function confirmRemove() {
    if (!input.remove || removePending) return
    setRemovePhase("removing")
    setRemoveError(null)
    let nextPhase: "closed" | "confirming" = "confirming"
    try {
      const result = await input.remove.onConfirm()
      if (!result.ok) {
        setRemoveError(result.error?.trim() || settingsT("settings.localModels.removeModelFailed"))
        return
      }
      nextPhase = "closed"
    } finally {
      setRemovePhase(nextPhase)
    }
  }

  return (
    <li
      className="grid min-h-[60px] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0 lg:grid-cols-[minmax(0,1fr)_72px_156px_180px_36px]"
      data-testid={input.testId}
    >
      <div className="flex min-w-0 flex-col">
        <strong className={cn(SETTINGS_ROW_LABEL_CLASS, "truncate")}>{input.name}</strong>
        <span className="text-platform-caption text-[var(--cv-fg-muted)]">{input.use}</span>
      </div>
      <span className="hidden text-end text-platform-caption tabular-nums text-[var(--cv-fg-secondary)] lg:block">{input.size ?? ""}</span>
      <span
        className={cn(
          "col-start-1 inline-flex min-w-0 items-center gap-2 text-platform-caption lg:col-start-auto",
          input.tone === "muted" ? "text-[var(--cv-fg-muted)]" : "text-[var(--cv-fg-secondary)]",
        )}
        data-testid={`${input.testId}-state`}
      >
        <span aria-hidden className={cn("size-2 shrink-0 rounded-[var(--cv-radius-pill)]", DOT_TONE[input.tone])} />
        <span className="min-w-0">{input.state}</span>
      </span>
      {/* Small widths: button and menu share the cell beside the name. Wide: their own columns. */}
      <div className="col-start-2 row-start-1 flex items-center justify-end gap-1 lg:contents">
        <span className="flex justify-end">
          {primary ? (
            <Button
              type="button"
              size="sm"
              variant={primary.emphasis === "primary" ? "default" : "outline"}
              aria-busy={primary.pending || undefined}
              data-testid={primary.testId}
              onClick={() => {
                if (!primary.pending) primary.onClick()
              }}
            >
              {primary.pending ? <Spinner className="size-[var(--cv-icon)]" aria-hidden /> : null}
              {primary.label}
            </Button>
          ) : null}
        </span>
        <span className="flex justify-end">
          {hasMenu ? (
            <RowMenu {...input} removePending={removePending} onAskRemove={() => { setRemoveError(null); setRemoveConfirmationOpen(true) }} />
          ) : null}
        </span>
      </div>
      {input.note ? (
        <p className="col-span-full m-0 text-platform-caption text-[var(--cv-fg-muted)]" data-testid={`${input.testId}-note`} title={input.noteDetail ? `${input.note}\n${input.noteDetail}` : undefined}>{input.note}</p>
      ) : null}
      {input.remove ? (
        <ConfirmDialog
          open={confirmRemoveOpen}
          onOpenChange={(open) => {
            if (!open) setRemoveError(null)
            setRemoveConfirmationOpen(open)
          }}
          title={settingsT("settings.localModels.confirmRemoveModelTitle")}
          objectName={input.remove.objectName}
          description={settingsT("settings.localModels.confirmRemoveModelDescription")}
          confirmLabel={settingsT("common.remove")}
          pendingLabel={settingsT("settings.common.removing")}
          isPending={removePending}
          error={removeError}
          onConfirm={() => {
            void confirmRemove()
          }}
          testId={`local-ai-remove-confirm-${input.testId}`}
        />
      ) : null}
    </li>
  )
}

function RowMenu(input: {
  readonly testId: string
  readonly name: string
  readonly menu: readonly CodevalancheLocalAiLibraryRowMenuItem[]
  readonly remove?: { readonly objectName: string } | null
  readonly removePending: boolean
  readonly onAskRemove: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={settingsT("settings.localModels.library.moreFor", { model: input.name })}
          data-testid={`${input.testId}-more`}
        >
          {input.removePending ? <Spinner className="size-[var(--cv-icon)]" aria-hidden /> : <MoreHorizontal className="size-[var(--cv-icon)]" aria-hidden />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {input.menu.map((item) => (
          <DropdownMenuItem key={item.id} data-testid={item.testId} onSelect={item.onSelect}>
            <item.icon aria-hidden />
            {item.label}
          </DropdownMenuItem>
        ))}
        {input.remove ? (
          <DropdownMenuItem variant="destructive" data-testid={`${input.testId}-remove`} onSelect={input.onAskRemove}>
            <Trash2 aria-hidden />
            {settingsT("settings.localModels.library.removeFromComputer")}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
