import * as React from 'react'

import { cn } from '@/lib/utils'
import { PLATFORM_TEXT_FIELD_STATE_CLASS } from '@/lib/ui/interaction-styles'

/**
 * Canonical multi-line text-field surface for the Codevalanche V2 active
 * platform shell. The visual contract is the multi-line analogue of the
 * Input primitive: same border / surface / focus / placeholder / aria-invalid
 * tokens, same single text-size, same flat surface (no drop shadow).
 * `min-h-16` keeps a fresh textarea at two-line height before
 * `field-sizing-content` grows it; consumers override resize behavior via
 * className.
 */
function Textarea({ className, variant = 'default', ...props }: React.ComponentProps<'textarea'> & {
  variant?: 'default' | 'strong' | 'bare'
}) {
  if (variant === 'bare') return (
    <textarea data-slot="textarea" data-variant="bare"
      className={cn('field-sizing-content min-w-0 bg-transparent outline-none placeholder:text-[var(--ui-text-placeholder)]', className)} {...props} />
  )
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'ui-hover-card field-sizing-content flex min-h-16 w-full rounded-cv-control border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2 text-sm text-[var(--cv-fg)] shadow-none outline-none transition-colors placeholder:text-[var(--ui-text-placeholder)] disabled:cursor-not-allowed disabled:bg-[var(--cv-surface-raised)] disabled:text-[var(--cv-fg-muted)] disabled:opacity-60',
        PLATFORM_TEXT_FIELD_STATE_CLASS,
        variant === 'strong' && 'border-[var(--cv-border-strong)] bg-[var(--cv-bg)] focus-visible:border-[var(--cv-fg-muted)]',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }
