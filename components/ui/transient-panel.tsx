'use client'

import * as React from 'react'
import { Root as DismissableLayer } from '@radix-ui/react-dismissable-layer'
import { DialogSurface } from './dialog'

/** Autocomplete stays attached to its editor; it never steals typing focus. */
export function TransientPanel({ children, onDismiss }: { children: React.ReactNode; onDismiss?: () => void }) {
  const node = React.useRef<HTMLDivElement | null>(null)
  return <DismissableLayer asChild ref={node} onDismiss={onDismiss}
    onInteractOutside={event => {
      const target = event.detail.originalEvent.target
      if (target instanceof Node && node.current?.parentElement?.contains(target)) event.preventDefault()
    }}
  >{children}</DismissableLayer>
}

/** Native summary geometry with the common popup lifecycle. */
export function DetailsPopover({ children, ...props }: React.ComponentProps<'details'>) {
  const [open, setOpen] = React.useState(false)
  const parts = React.Children.toArray(children)
  const summary = React.isValidElement<{ 'aria-label'?: string; children?: React.ReactNode }>(parts[0]) ? parts[0].props : null
  const label = summary?.['aria-label'] ?? (typeof summary?.children === 'string' ? summary.children : undefined)
  return <details {...props} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    {parts[0]}
    {open ? <DialogSurface aria-label={label} onClose={() => setOpen(false)} modal={false}>{parts[1]}</DialogSurface> : null}
  </details>
}
