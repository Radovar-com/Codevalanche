"use client"

import { useCallback, useEffect, useRef, useState } from "react"

export type CodevalancheStudioDiscardChangesConfirmation = {
  open: boolean
  confirmDiscardChanges: () => Promise<boolean>
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}

export function useCodevalancheStudioDiscardChangesConfirmation(
  isDirty: boolean,
): CodevalancheStudioDiscardChangesConfirmation {
  const [open, setOpen] = useState(false)
  const resolverRef = useRef<((confirmed: boolean) => void) | null>(null)

  const settle = useCallback((confirmed: boolean) => {
    const resolve = resolverRef.current
    resolverRef.current = null
    setOpen(false)
    resolve?.(confirmed)
  }, [])

  const confirmDiscardChanges = useCallback(() => {
    if (!isDirty) return Promise.resolve(true)
    if (resolverRef.current) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      resolverRef.current = resolve
      setOpen(true)
    })
  }, [isDirty])

  useEffect(() => {
    if (!isDirty && resolverRef.current) settle(true)
  }, [isDirty, settle])

  useEffect(() => () => {
    const resolve = resolverRef.current
    resolverRef.current = null
    resolve?.(false)
  }, [])

  return {
    open,
    confirmDiscardChanges,
    onOpenChange: (nextOpen) => {
      if (nextOpen) setOpen(true)
      else settle(false)
    },
    onConfirm: () => settle(true),
  }
}
