"use client"
import { TransientPanel } from "@/components/ui/transient-panel"

import { ExternalLink, Earth as Globe2, History, Search } from "@/components/ui/icons"
import type { RefObject } from "react"
import type { CodevalancheUserBrowserSuggestion } from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import { Button } from "@/components/ui/button"

function SuggestionIcon({ suggestion }: { suggestion: CodevalancheUserBrowserSuggestion }) {
  if (suggestion.kind === "search") return <Search className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
  if (suggestion.kind === "history") return <History className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
  if (suggestion.kind === "navigate") return <ExternalLink className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
  return <Globe2 className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" />
}

/** The toolbar measures this popup so native child windows reserve its space. */
export function CodevalancheStudioBrowserAddressSuggestions(input: {
  onDismiss?: () => void
  suggestions: readonly CodevalancheUserBrowserSuggestion[]
  suggestionsRef: RefObject<HTMLDivElement | null>
  onChooseSuggestion: (suggestion: CodevalancheUserBrowserSuggestion) => void
}) {
  return (
    <TransientPanel onDismiss={input.onDismiss}><div
      ref={input.suggestionsRef}
      data-testid="codevalanche-browser-address-suggestions"
      className="cv-surface-enter absolute left-0 right-0 top-[var(--cv-size-browser-address-suggestions-top)] z-30 overflow-hidden rounded-xl border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] shadow-lg"
    >
      <div className="max-h-64 overflow-auto p-1">
        {input.suggestions.map((suggestion) => (
          <Button variant="native" size="unstyled"
            key={suggestion.id}
            type="button"
            data-testid="codevalanche-browser-address-suggestion"
            className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-platform-caption text-[var(--cv-fg)] transition-colors ui-hover-surface"
            onMouseDown={(event) => {
              // Mouse-down keeps the address input focused through the click.
              event.preventDefault()
            }}
            onClick={() => input.onChooseSuggestion(suggestion)}
          >
            <span className="flex size-[var(--cv-icon)] shrink-0 items-center justify-center rounded-sm bg-[var(--cv-surface-raised)]">
              <SuggestionIcon suggestion={suggestion} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{suggestion.title}</span>
              <span className="block truncate text-platform-caption text-[var(--cv-fg-muted)]">{suggestion.detail}</span>
            </span>
          </Button>
        ))}
      </div>
    </div></TransientPanel>
  )
}
