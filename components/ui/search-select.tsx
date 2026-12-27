'use client'

import * as React from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ChevronDown } from '@/components/ui/icons'
import { EmptyState } from '@/components/ui/screen-states'
import { SearchField } from '@/components/ui/search-field'
import { SELECT_TRIGGER_CLASS } from '@/components/ui/select'
import { cn } from '@/lib/utils'

type SearchSelectRow = {
  readonly value: string
  readonly label: React.ReactNode
  readonly testId?: string
}

/** From this many choices on, the open list has a search field and one steady height. */
const SEARCH_FROM_OPTIONS = 8

/**
 * A Select for lists too long to read (owner, 26 Dec 2026: with 66 languages a
 * plain list never ends). It opens on the search field: Down or Tab enters the
 * rows, Up from the first one returns, Enter in the field takes the first row
 * found, and a letter typed anywhere in the list goes to the search. A list
 * short enough to see whole opens without the field. Callers own the matching
 * and every word shown.
 */
export function SearchSelect({ value, count, find, onValueChange, words, disabled, testId, align = 'start', className, children, ...labels }: {
  value: string
  /** How many choices there are with nothing typed. */
  count: number
  /** The rows for what was typed, best match first; every row for an empty search. */
  find: (query: string) => readonly SearchSelectRow[]
  onValueChange: (value: string) => void
  words: { search: string; clear: string; nothingFound: string }
  disabled?: boolean
  testId?: string
  /** The edge of the closed control the open list lines up with. */
  align?: 'start' | 'end'
  /** The closed control's size and text. */
  className?: string
  /** What the closed control shows. */
  children: React.ReactNode
  'aria-label'?: string
  'aria-labelledby'?: string
}) {
  // What is typed in the open list; null while it is closed, so it always opens on an empty search.
  const [typed, setTyped] = React.useState<string | null>(null)
  const query = typed ?? ''
  const searchRef = React.useRef<HTMLInputElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const searchable = count >= SEARCH_FROM_OPTIONS
  const rows = typed === null ? [] : find(query)
  // Signs the matching ignores ("-") leave every row, and then Enter has nothing to take.
  const searching = query !== '' && rows.length < count
  const chosenId = React.useId()
  const firstRow = () => listRef.current?.querySelector<HTMLElement>('[role="menuitemradio"]')

  function choose(next: string) {
    setTyped(null)
    if (next !== value) onValueChange(next)
  }

  return (
    <DropdownMenu open={typed !== null} onOpenChange={(open) => setTyped(open ? '' : null)}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="native"
          size="unstyled"
          disabled={disabled}
          data-size="default"
          data-testid={testId}
          {...labels}
          // The label is the control's name; what is chosen is said after it, as a Select says it.
          aria-describedby={chosenId}
          className={cn(SELECT_TRIGGER_CLASS, className)}
        >
          <span id={chosenId} className="min-w-0 truncate">{children}</span>
          <ChevronDown aria-hidden className="cv-chevron size-[var(--cv-icon)] opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        sideOffset={6}
        collisionPadding={12}
        {...labels}
        className="flex w-88 max-w-(--radix-dropdown-menu-content-available-width) flex-col overflow-hidden"
        // The menu focuses itself on opening and when the pointer leaves a row; the search takes both.
        onFocusCapture={(event) => {
          if (!searchable || event.target !== event.currentTarget) return
          event.stopPropagation()
          searchRef.current?.focus({ preventScroll: true })
        }}
        onKeyDownCapture={(event) => {
          if (!searchable || event.target === searchRef.current || event.key.length !== 1 || event.key === ' ') return
          if (event.ctrlKey || event.metaKey || event.altKey) return
          event.stopPropagation()
          searchRef.current?.focus()
        }}
      >
        {searchable ? (
          <SearchField
            ref={searchRef}
            className="mb-1 shrink-0"
            value={query}
            onValueChange={setTyped}
            placeholder={words.search}
            aria-label={words.search}
            clearLabel={words.clear}
            onKeyDown={(event) => {
              if (event.key === 'Escape') return
              if (event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey)) {
                event.preventDefault()
                firstRow()?.focus()
              } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                // Never let Enter reach a form around the list.
                event.preventDefault()
                if (searching && rows[0]) choose(rows[0].value)
              }
              event.stopPropagation()
            }}
          />
        ) : null}
        <div
          ref={listRef}
          className={cn('min-h-0 overflow-y-auto overscroll-contain', searchable && 'h-cv-favorite-model-menu-h [scrollbar-gutter:stable]')}
          onKeyDownCapture={(event) => {
            if (!searchable || (event.key !== 'Tab' && !(event.key === 'ArrowUp' && event.target === firstRow()))) return
            event.preventDefault()
            event.stopPropagation()
            searchRef.current?.focus()
          }}
        >
          <DropdownMenuRadioGroup value={value} onValueChange={choose}>
            {rows.map((option, index) => (
              <DropdownMenuRadioItem
                key={option.value}
                value={option.value}
                data-testid={option.testId}
                className={cn(searching && index === 0 && 'bg-[var(--cv-surface-raised)]')}
              >
                <span className="min-w-0 flex-1">{option.label}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {typed !== null && rows.length === 0 ? (
            <EmptyState variant="inline" role="status" className="px-3 py-2 text-platform-body text-[var(--cv-fg-muted)]" message={words.nothingFound} />
          ) : null}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
