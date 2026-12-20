import * as React from 'react'

import { cn } from '@/lib/utils'
import { PLATFORM_TEXT_FIELD_STATE_CLASS } from '@/lib/ui/interaction-styles'

/**
 * Canonical text field surface for the Codevalanche V2 active platform shell.
 *
 * The visual contract is the SAME as `CenterSearchInput` (32 px, control radius,
 * border-subtle, bg-surface, neutral focus border, no drop shadow)
 * MINUS the leading search icon and the trailing X clear button — i.e. a
 * search field stripped to just the input chrome. This guarantees that any
 * default `<Input>` consumer renders exactly like a search input would render with
 * its decorations removed, and lets every form on V2 share one input idiom.
 *
 * `variant="strong"` preserves the strong rest border and page-colored surface
 * of ordinary settings fields migrated to this primitive.
 *
 * `variant="bare"` is the field part of a composite whose container already
 * draws the chrome and the focus indication (for example a search chip that
 * shows `:focus-within`). It adds no border, surface, size or ring of its own,
 * so the container keeps its approved geometry; the container must keep a
 * visible focus state. Value, ref, type and every native attribute pass through.
 *
 * Notes for consumers:
 * - The drop shadow (Tailwind shadow-* utility) was removed deliberately —
 *   search fields on the platform are flat and the user pinpointed the
 *   lingering drop shadow on component preview playground inputs as
 *   visually wrong.
 * - Default height matches the CenterSearchInput row rhythm. Consumers
 *   that need a smaller variant (e.g. inline dimension inputs in
 *   WorkspacePreviewPanel) override via the className prop.
 */
type InputProps = React.ComponentProps<'input'> & { variant?: 'default' | 'strong' | 'bare' }

const BARE_INPUT_CLASS =
  'min-w-0 bg-transparent outline-none placeholder:text-[var(--ui-text-placeholder)] disabled:cursor-not-allowed disabled:opacity-60'

function Input({ className, type, variant = 'default', ...props }: InputProps) {
  if (variant === 'bare') return <input type={type} data-slot="input" data-variant="bare" className={cn(BARE_INPUT_CLASS, className)} {...props} />
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'h-[var(--cv-control-md)] w-full min-w-0 rounded-cv-control border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-1 text-sm text-[var(--cv-fg)] shadow-none outline-none transition-colors placeholder:text-[var(--ui-text-placeholder)] selection:bg-[var(--codevalanche-teal)] selection:text-[var(--cv-accent-contrast)] file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-[var(--cv-fg)] disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-[var(--cv-surface-raised)] disabled:text-[var(--cv-fg-muted)] disabled:opacity-60',
        // Search fields keep their established chrome, including the Carbon picker.
        type !== 'search' && 'ui-hover-card',
        PLATFORM_TEXT_FIELD_STATE_CLASS,
        variant === 'strong' && 'border-[var(--cv-border-strong)] bg-[var(--cv-bg)] focus-visible:border-[var(--cv-fg-muted)]',
        className,
      )}
      {...props}
    />
  )
}

export { Input }
