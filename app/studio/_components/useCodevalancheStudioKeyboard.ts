"use client"

import { useEffect, useRef } from 'react'
import { readCodevalancheDesktopModeFromGlobal } from '../../../lib/desktop/codevalancheDesktopModeClient.ts'
import { buildCodevalancheKeyboardContext, matchCodevalancheKeyboardCommand, type CodevalancheKeyboardKeymap } from '../../../lib/ui/keyboard-keymap.ts'
import { listCodevalancheKeyboardShortcuts, resolveCodevalancheKeyboardPlatform } from '../../../lib/ui/keyboard-shortcuts.ts'
import { classifyCodevalancheKeyboardTarget, isCodevalancheTerminalKeypress, isCodevalancheTextEditingKeypress } from '../../../lib/ui/keyboard-desktop-menu.ts'
import { isCodevalancheKeyboardCommandAvailable } from '../../../lib/ui/keyboard-surface-context.ts'

export function useCodevalancheStudioKeyboard(input: {
  keymap: CodevalancheKeyboardKeymap
  sidePanelOpen: boolean
  paletteOpen: boolean
  onCommand: (command: string) => boolean
}): void {
  const latest = useRef(input)
  useEffect(() => { latest.current = input })
  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (!isCodevalancheKeyboardCommandAvailable(event)) return
      const current = latest.current
      const platform = resolveCodevalancheKeyboardPlatform(navigator)
      const context = buildCodevalancheKeyboardContext({ activeElement: document.activeElement, sidePanelOpen: current.sidePanelOpen, paletteOpen: current.paletteOpen })
      const target = classifyCodevalancheKeyboardTarget(event.target)
      if (isCodevalancheTextEditingKeypress(event, platform, target)) return
      if (context.terminalFocus && isCodevalancheTerminalKeypress(event, {ctrlAltIsAltGraph: readCodevalancheDesktopModeFromGlobal().platform !== "linux"})) return
      const command = matchCodevalancheKeyboardCommand(listCodevalancheKeyboardShortcuts(), current.keymap, event, platform, context, { textInputTarget: target !== 'none' })
      if (command && current.onCommand(command)) event.preventDefault()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [])
}
