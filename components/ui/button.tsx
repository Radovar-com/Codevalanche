import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ClassProp } from 'class-variance-authority/types'

import { cn } from '@/lib/utils'
import { PLATFORM_FOCUS_RING_CLASS, PLATFORM_TRANSITION_CLASS } from '@/lib/ui/interaction-styles'

const buttonSizes = {
  unstyled: '',
  /** The default is the decision size: 32 px tall, 14 px words, 12 px inset. */
  default: "[--cv-btn-h:var(--cv-control-md)] [--cv-btn-pad-y:var(--cv-space-1)] h-[var(--cv-control-md)] gap-[var(--cv-space-2)] px-[var(--cv-space-3)] leading-[calc(22/14)]",
  /** A decision: 32 px tall, 14 px words, 12 px inset, 16 px icon, all scale steps that follow the text size setting. */
  sm: "[--cv-btn-h:var(--cv-control-md)] [--cv-btn-pad-y:var(--cv-space-1)] h-[var(--cv-control-md)] rounded-[var(--cv-radius-control)] gap-[var(--cv-space-2)] px-[var(--cv-space-3)] text-platform-body leading-[calc(22/14)] [&_svg:not([class*='size-'])]:size-[var(--cv-icon)]",
  /** An action inside a line or under a card's words (Try again, View changes, Undo): 24 px tall, 12 px words, 8 px inset. */
  xs: "[--cv-btn-h:var(--cv-control-sm)] h-[var(--cv-control-sm)] rounded-[var(--cv-radius-control)] gap-[var(--cv-space-1)] px-[var(--cv-space-2)] text-platform-caption leading-[1.5] [&_svg:not([class*='size-'])]:size-[var(--cv-icon)]",
  /** The one main action of a first-run or empty screen: 40 px tall, 16 px inset. */
  lg: "[--cv-btn-h:var(--cv-control-lg)] h-[var(--cv-control-lg)] gap-[var(--cv-space-2)] px-[var(--cv-space-4)] leading-[calc(22/14)]",
  icon: 'size-[var(--cv-control-md)]',
  'icon-sm': 'size-[var(--cv-control-md)]',
  /** The composer's round action (Send, Stop): 32 px, the scale's 16 px icon. */
  'icon-composer': "size-[var(--cv-control-md)] rounded-cv-pill [&_svg:not([class*='size-'])]:size-[var(--cv-icon)]",
  /** A quiet row of small actions under a message (copy, fork): 24 px, the scale's 16 px icon. */
  'icon-xs': "size-[var(--cv-control-sm)] rounded-[var(--cv-radius-control)] [&_svg:not([class*='size-'])]:size-[var(--cv-icon)]",
  'icon-lg': 'size-[var(--cv-control-lg)]',
}

const legacyButtonVariants = cva(
  `inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-cv-control text-sm font-medium outline-none ${PLATFORM_TRANSITION_CLASS} disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 ${PLATFORM_FOCUS_RING_CLASS} [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-[var(--cv-icon)]`,
  {
    variants: {
      variant: {
        unstyled:
          `text-[inherit] font-[inherit] ${PLATFORM_FOCUS_RING_CLASS} disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50`,
        default:
          'ui-hover-primary border border-transparent bg-[var(--cv-accent)] text-[var(--cv-accent-contrast)]',
        destructive:
          'ui-hover-destructive [--cv-hover-destructive-fill:var(--cv-danger-hover)] border border-transparent bg-[var(--cv-danger)] text-[var(--cv-danger-contrast)] focus-visible:ring-[var(--cv-danger)]/40',
        outline:
          'ui-hover-card border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--cv-fg)] shadow-sm',
        secondary:
          'ui-hover-card border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] text-[var(--cv-fg)]',
        subtle:
          'ui-hover-surface [--cv-hover-surface-ink:var(--cv-accent)] border border-transparent bg-[color-mix(in_srgb,var(--cv-accent)_8%,var(--cv-surface))] text-[var(--cv-accent)]',
        premium:
          'ui-hover-primary border border-transparent bg-[linear-gradient(135deg,var(--cv-accent),var(--cv-accent-hover))] text-[var(--cv-accent-contrast)] shadow-[0_14px_34px_color-mix(in_srgb,var(--cv-accent)_28%,transparent)]',
        ghost:
          'ui-hover-surface border border-transparent text-[var(--cv-fg-secondary)]',
        /** A destructive action that is not the page's main one (Delete beside Sign out): red text, no fill until hover. */
        'danger-ghost':
          'ui-hover-destructive border border-transparent text-[var(--cv-danger)] focus-visible:ring-[var(--cv-danger)]/40',
        link: 'border border-transparent text-[var(--cv-accent)] underline-offset-4 hover:underline',
      },
      size: buttonSizes,
    },
    compoundVariants: [
      {
        variant: ["default", "destructive", "outline", "secondary", "subtle", "premium", "ghost", "danger-ghost", "link"],
        size: ["icon", "icon-sm", "icon-xs", "icon-lg"],
        className: "rounded-cv-pill",
      },
      {
        variant: ["default", "destructive", "outline", "secondary", "subtle", "premium", "ghost", "danger-ghost", "link"],
        size: ["default", "sm", "lg"],
        className: "py-[var(--cv-space-1)] text-platform-body",
      },
    ],
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

const nativeButtonVariants = cva(
  `${PLATFORM_TRANSITION_CLASS} ${PLATFORM_FOCUS_RING_CLASS}`,
  { variants: { size: buttonSizes }, defaultVariants: { size: 'default' } },
)

type ButtonVariantOptions = Omit<VariantProps<typeof legacyButtonVariants>, 'variant'> & {
  variant?: VariantProps<typeof legacyButtonVariants>['variant'] | 'native'
} & ClassProp

// The legacy generator also preserves CVA's explicit null/default behavior.
// Native presentation opts out of its anatomy; pair it with size="unstyled".
function buttonVariants(options: ButtonVariantOptions = {}) {
  const { variant, ...rest } = options
  if (variant === 'native') return nativeButtonVariants(rest)
  return legacyButtonVariants({ ...rest, variant })
}

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot : 'button'

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
