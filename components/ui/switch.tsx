'use client'

import * as React from 'react'
import * as SwitchPrimitive from '@radix-ui/react-switch'

import { cn } from '@/lib/utils'
import { PLATFORM_FOCUS_RING_CLASS, PLATFORM_TRANSITION_CLASS } from '@/lib/ui/interaction-styles'

/**
 * The platform's on/off control.
 *
 * THREE STATES, THREE APPEARANCES. On is a filled accent track; off is a solid
 * grey track; disabled is either of those at reduced opacity with no pointer.
 * The previous version had only two: it painted off with a border token —
 * roughly a tenth of a per cent of ink — and then dimmed disabled to half
 * opacity, so a switch you could turn on and a switch you could not looked the
 * same. Off is the state a user has to recognise instantly, and it now carries
 * as much colour as on does.
 *
 * THE KNOB IS WHITE IN BOTH STATES. It used to take the surface colour, which
 * is near-black on the dark theme, so the moving part of the control
 * disappeared into the track. White reads as a knob on grey and on teal alike,
 * and the small shadow is what keeps it legible on the light theme, where the
 * track is pale.
 *
 * Colours live in `--ui-switch-*` (app/globals.css) rather than here, so both
 * themes decide them in the one place every other token is decided.
 */
function Switch({
  className,
  variant = 'track',
  children,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  variant?: 'track' | 'icon'
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={variant === 'icon' ? cn(
        PLATFORM_TRANSITION_CLASS,
        PLATFORM_FOCUS_RING_CLASS,
        'cv-press',
        className,
      ) : cn(
        // Geometry, and it has to add up. The track is 32×18.4 with 2px of
        // padding and NO border: a transparent 1px border still consumes the
        // box, which left an inner height of 12.4px for a 16px knob. The knob
        // could not fit, so it overhung the right end when on — flush there,
        // and visibly inset on the left when off. 14px of knob inside 14.4px
        // of inner height leaves the same 2px gap at both ends.
        //
        // The padding is `p-0.5` (0.125rem) rather than a pixel literal:
        // identical at the default root size, and unlike a fixed 2px it follows
        // the UI scale, which every other length in this control already does.
        // A knob and a track that scale while the gap between them does not is
        // how a switch stops adding up at 125%.
        'cv-switch peer inline-flex h-[var(--cv-control-sm)] w-[calc(var(--cv-u)*40)] shrink-0 items-center rounded-full p-[var(--cv-space-1)]',
        'transition-colors outline-none',
        'data-[state=checked]:bg-[var(--ui-switch-track-on)]',
        'data-[state=unchecked]:bg-[var(--ui-switch-track-off)]',
        'focus-visible:ring-[length:var(--cv-size-focus-ring)] focus-visible:ring-[var(--ui-ring-focus)] focus-visible:border-[var(--codevalanche-teal)]',
        'disabled:cursor-not-allowed disabled:opacity-40',
        'enabled:hover:shadow-[0_0_0_3px_color-mix(in_srgb,var(--codevalanche-teal)_12%,transparent)]',
        className,
      )}
      {...props}
    >
      {variant === 'icon' ? children : <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          'pointer-events-none block size-[var(--cv-icon)] rounded-full bg-[var(--ui-switch-thumb)]',
          'shadow-[var(--ui-switch-thumb-shadow)] ring-0 transition-transform duration-150 ease-out',
          // Inner width is 28px and the knob is 14px, so the whole travel is
          // exactly one knob width — `translate-x-full`, not a calc that has to
          // be re-derived every time the size changes.
          'data-[state=checked]:translate-x-full data-[state=unchecked]:translate-x-0',
          'rtl:data-[state=checked]:-translate-x-full',
        )}
      />}
    </SwitchPrimitive.Root>
  )
}

export { Switch }
