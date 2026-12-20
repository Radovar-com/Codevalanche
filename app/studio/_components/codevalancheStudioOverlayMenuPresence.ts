"use client"

import { useCallback, useLayoutEffect, useRef, useState } from 'react'

/** A portalled child menu cannot outlive the overlay which owns its trigger. */
export function useCodevalancheOverlayMenuPresence(panelOpen: boolean) {
  const [menuOpen, setMenuOpen] = useState(false)
  const panelRef = useRef(panelOpen)
  panelRef.current = panelOpen
  useLayoutEffect(() => { if (!panelOpen) setMenuOpen(false) }, [panelOpen])
  const onOpenChange = useCallback((open: boolean) => setMenuOpen(open && panelRef.current), [])
  return { open: panelOpen && menuOpen, onOpenChange }
}
