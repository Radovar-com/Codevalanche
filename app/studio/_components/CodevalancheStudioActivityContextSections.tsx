"use client"

import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { registerCodevalancheActivityEditCancel } from './codevalancheStudioActivityEditAuthority.ts'
import { Check, Pin, Trash2 } from "@/components/ui/icons"
import { CodevalancheStudioActivityLabeledSection } from "./CodevalancheStudioActivitySectionFrame"
import { CodevalancheStudioActivityRow } from "./CodevalancheStudioActivityRow"

import { getCodevalancheActivityInboxModuleCopy } from "@/lib/ui/activity-inbox-copy.ts"
import { codevalancheActivityInboxModuleOccupies } from "@/lib/ui/activity-inbox-occupancy.ts"
import {
  isCodevalancheActivityInboxModuleVisible,
  type CodevalancheActivityInboxPreferences,
} from "@/lib/ui/activity-inbox-preferences.ts"
import {
  useCodevalancheStudioActivityContext,
} from "./useCodevalancheStudioActivityContext"


export function CodevalancheStudioActivityContextSections(input: {
  workspaceId: string
  conversationId: string
  open: boolean
  preferences: CodevalancheActivityInboxPreferences
}) {
  const controller = useCodevalancheStudioActivityContext({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    enabled: input.open,
  })
  const context = controller.context
  const pending = controller.saving
  const error = controller.error
  if (!input.open && !context) return null
  return (
    <>
      <CodevalancheStudioActivityPinnedMessages
        pins={context?.pinnedMessages ?? []}
        visible={isCodevalancheActivityInboxModuleVisible(input.preferences, "pinned_messages")}
        pending={pending}
        onUpdate={(id, patch) => void controller.updatePin(id, patch)}
        onDelete={id => void controller.unpinMessage(id)}
      />
      <span className="sr-only" aria-live="polite">{pending ? studioT("studio.remaining.savingActivityContext") : error ?? ""}</span>
      {error ? <p role="alert" className="mx-1 mt-1.5 rounded-lg border border-[color-mix(in_srgb,var(--cv-danger)_28%,transparent)] bg-[color-mix(in_srgb,var(--cv-danger)_10%,transparent)] px-2.5 py-1.5 text-platform-caption leading-[1.35] text-[var(--cv-danger)]">{error}</p> : null}
    </>
  )
}

type ActivityPin = NonNullable<ReturnType<typeof useCodevalancheStudioActivityContext>["context"]>["pinnedMessages"][number]

export function CodevalancheStudioActivityPinnedMessages(input: {
  pins: readonly ActivityPin[]
  visible: boolean
  pending: boolean
  onUpdate: (id: string, patch: { label?: string; done?: boolean }) => void
  onDelete: (id: string) => void
}) {
  if (!codevalancheActivityInboxModuleOccupies("pinned_messages", {
    enabled: input.visible, capable: input.pins.length > 0, hasContent: input.pins.length > 0,
  })) return null
  return <CodevalancheStudioActivityLabeledSection label={getCodevalancheActivityInboxModuleCopy("pinned_messages").label}>
    {input.pins.map(pin => (
      <ContextEditableRow
        key={pin.id}
        icon={<Pin className="size-[var(--cv-icon)]" />}
        label={pin.label}
        done={pin.done}
        available={pin.available}
        disabled={input.pending}
        onLabel={label => input.onUpdate(pin.id, { label })}
        onDone={done => input.onUpdate(pin.id, { done })}
        onDelete={() => input.onDelete(pin.id)}
      />
    ))}
  </CodevalancheStudioActivityLabeledSection>
}

function ContextEditableRow(input: {
  icon: ReactNode
  label: string
  done: boolean
  available: boolean
  disabled: boolean
  onLabel: (label: string) => void
  onDone: (done: boolean) => void
  onDelete: () => void
}) {
  const [draft, setDraft] = useState(input.label)
  const cancelledRef = useRef(false)
  const unregisterRef = useRef<(() => void) | null>(null)
  const labelRef = useRef(input.label)
  labelRef.current = input.label
  useEffect(() => setDraft(input.label), [input.label])
  useEffect(() => () => unregisterRef.current?.(), [])
  const controlClass = "inline-flex size-6 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface focus-visible:outline-2 focus-visible:outline-[var(--ui-ring-focus)]"
  return (
    <CodevalancheStudioActivityRow
      leadingAction={!input.disabled ? <Button variant="native" size="unstyled" type="button" aria-label={input.done ? studioT("studio.remaining.markNotDone") : studioT("studio.remaining.markDone")} onClick={() => input.onDone(!input.done)} className={controlClass}>
        {input.done ? <Check className="size-[var(--cv-icon)] text-[var(--cv-success)]" /> : input.icon}
      </Button> : <span aria-hidden className="text-[var(--cv-fg-muted)]">{input.icon}</span>}
      label={!input.disabled ? <Input
          variant="bare"
          value={draft}
          title={input.label}
          aria-label={studioT("studio.context.renameNamed", { name: input.label })}
          onFocus={(event) => {
            unregisterRef.current?.()
            cancelledRef.current = false
            unregisterRef.current = registerCodevalancheActivityEditCancel(event.currentTarget, () => {
              cancelledRef.current = true
              setDraft(labelRef.current)
            })
          }}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            unregisterRef.current?.()
            unregisterRef.current = null
            if (cancelledRef.current) { cancelledRef.current = false; return }
            if (draft.trim() && draft.trim() !== input.label) input.onLabel(draft.trim())
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur()
            if (event.key === "Escape") {
              cancelledRef.current = true
              setDraft(input.label)
              event.currentTarget.blur()
            }
          }}
          className={`h-6 w-full truncate rounded-sm text-platform-caption focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--ui-ring-focus)] ${input.done ? "line-through opacity-60" : ""}`}
        /> : <span className={`block truncate ${input.done ? "line-through opacity-60" : ""}`}>{input.label}</span>}
      value={!input.available ? <span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--cv-warning)_14%,transparent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--cv-warning)]">{studioT("studio.context.missing")}</span> : undefined}
      actionOnHover
      action={!input.disabled ? <Button variant="native" size="unstyled" type="button" aria-label={studioT("studio.context.deleteNamed", { name: input.label })} onClick={input.onDelete} className={controlClass + " hover:text-[var(--cv-danger)]"}>
        <Trash2 className="size-[var(--cv-icon)]" />
      </Button> : null}
    />
  )
}
