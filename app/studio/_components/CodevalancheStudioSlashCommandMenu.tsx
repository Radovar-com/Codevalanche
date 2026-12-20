"use client"
import { TransientPanel } from "@/components/ui/transient-panel"

import { EmptyState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import { useEffect, type RefObject } from "react"
import { SquareSlash } from "@/components/ui/icons"
import type { CodevalancheStudioHarnessSlashCommand } from "./codevalancheStudioSlashCommands"

type DisplayCommand = CodevalancheStudioHarnessSlashCommand & { disabledReason?: string | null }

function stripLeadingSlash(label: string) {
  return label.startsWith("/") ? label.slice(1) : label
}

export function CodevalancheStudioSlashCommandMenu(input: {
  onDismiss: () => void
  id: string
  menuRef: RefObject<HTMLDivElement | null>
  commands: readonly DisplayCommand[]
  activeIndex: number
  notice?: string | null
  /** The selected harness's name: the badge says who runs each command. */
  harnessLabel?: string | null
  onActiveIndexChange: (index: number) => void
  onSelectCommand: (command: CodevalancheStudioHarnessSlashCommand) => void
}) {
  const activeCommand = input.commands[input.activeIndex]
  const activeOptionId = activeCommand ? `${input.id}-${activeCommand.id}` : null
  useEffect(() => {
    if (!activeOptionId) return
    input.menuRef.current?.querySelector<HTMLElement>(`#${CSS.escape(activeOptionId)}`)
      ?.scrollIntoView({ block: "nearest" })
  }, [activeOptionId, input.menuRef])
  return (
    <TransientPanel onDismiss={input.onDismiss}><div
      ref={input.menuRef}
      id={input.id}
      role="listbox"
      aria-label={studioT("studio.core.selectedHarnessSlashCommands")}
      className="cv-surface-enter absolute bottom-[var(--cv-size-slash-command-menu-bottom)] start-0 z-40 max-h-72 w-[min(calc(var(--cv-u)*480),100%,calc(100vw-2rem))] max-w-[var(--cv-size-slash-command-menu-max-w)] overflow-y-auto rounded-xl border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] p-2 shadow-xl"
    >
      {input.notice ? <div role="status" className="px-2 py-2 text-platform-caption text-[var(--ui-text-muted)]">{input.notice}</div> : null}
      {input.commands.length > 0 ? (
        input.commands.map((command, index) => {
          const active = index === input.activeIndex
          const disabledReason = command.disabledReason ?? null
          return (
            <button
              key={command.id}
              id={`${input.id}-${command.id}`}
              type="button"
              role="option"
              aria-selected={active}
              aria-disabled={disabledReason ? true : undefined}
              disabled={Boolean(disabledReason)}
              onMouseEnter={() => input.onActiveIndexChange(index)}
              onFocus={() => input.onActiveIndexChange(index)}
              onPointerDown={(event) => {
                if (event.button !== 0) return
                event.preventDefault()
                event.stopPropagation()
                if (disabledReason) return
                input.onSelectCommand(command)
              }}
              onClick={(event) => {
                if (event.detail === 0 && !disabledReason) {
                  input.onSelectCommand(command)
                }
              }}
              className={[
                "flex min-h-[var(--cv-control-lg)] w-full items-center gap-2 rounded-lg px-2 py-2 text-start transition-colors",
                active
                  ? "bg-[var(--ui-bg-surface-hover)] text-[var(--ui-text-primary)]"
                  : "text-[var(--ui-text-secondary)] hover:bg-[var(--ui-bg-surface-hover)] hover:text-[var(--ui-text-primary)]",
              ].join(" ")}
            >
              <span className="flex size-[var(--cv-control-sm)] shrink-0 items-center justify-center rounded-md border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface-2)] text-[var(--ui-text-muted)]">
                <SquareSlash className="size-[var(--cv-icon)]" />
              </span>
              <span className="min-w-0 flex-1">
                {/*
                  The title only earns its slot when it says something the
                  label does not. A harness declares a command by NAME, and
                  the normalizer builds both fields from it -- label `/review`,
                  title `review` -- so every harness command was printing its
                  own name twice, side by side.
                */}
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-mono text-platform-caption font-semibold text-[var(--ui-text-primary)]">
                    {command.label}
                  </span>
                  {command.title && command.title !== stripLeadingSlash(command.label) ? (
                    <span className="min-w-0 truncate text-platform-caption font-medium">
                      {command.title}
                    </span>
                  ) : null}
                </span>
                <span className="mt-1 block truncate text-platform-caption text-[var(--ui-text-muted)]">
                  {command.description}
                </span>
                {disabledReason ? (
                  <span className="mt-1 block whitespace-normal text-platform-caption text-[var(--ui-text-secondary)]">
                    {disabledReason}
                  </span>
                ) : null}
              </span>
              <span data-testid="codevalanche-slash-command-owner" className="shrink-0 rounded-md border border-[var(--ui-border-subtle)] px-2 py-0 text-platform-caption uppercase text-[var(--ui-text-muted)]">
                {command.source === "app" ? "Codevalanche" : input.harnessLabel || studioT("studio.core.harnessLowercase")}
              </span>
            </button>
          )
        })
      ) : (
        <EmptyState message={studioT("studio.core.noMatchingCommands")} actionLabel={studioT("studio.core.close")} onAction={input.onDismiss} />
      )}
    </div></TransientPanel>
  )
}
