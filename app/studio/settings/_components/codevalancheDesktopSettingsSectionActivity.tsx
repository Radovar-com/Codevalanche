"use client"
/**
 * Whether the Settings section rendering right now is the VISIBLE one —
 * Lot 4 / 4D.1.
 *
 * WHY A CONTEXT AND NOT AN UNMOUNT. A visited section stays mounted on purpose:
 * unmounting it loses the form state, the expanded accordion, the scroll
 * position and the focus the user left behind, and re-mounting it re-runs every
 * first-load fetch. What must stop is not the section, it is its OBSERVATIONS —
 * the polls and timers that keep asking the machine questions on behalf of a tab
 * nobody is looking at. Before this, every section ever visited kept polling for
 * the rest of the dialog's life, so the request rate grew with each visit.
 *
 * WHY A CONTEXT AND NOT A PROP. The sections are reached through `lazy()` from
 * one wrapper that already knows which one is active. Threading a prop would
 * mean touching every section signature and every test that renders one
 * directly; a context defaults to `true`, so a section rendered on its own — in
 * a test, or anywhere outside the panel — behaves exactly as it does today.
 *
 * `true` IS THE SAFE DEFAULT here: it means "observe", which is the old
 * behaviour. A section that wrongly believed it was hidden would stop refreshing
 * and show stale machine state as if it were current, and that is the worse
 * failure of the two.
 */
import { createContext, useContext, type ReactNode } from "react"

const CodevalancheDesktopSettingsSectionActiveContext = createContext<boolean>(true)

export function CodevalancheDesktopSettingsSectionActivityProvider(input: {
  readonly active: boolean
  readonly children: ReactNode
}) {
  return (
    <CodevalancheDesktopSettingsSectionActiveContext.Provider value={input.active}>
      {input.children}
    </CodevalancheDesktopSettingsSectionActiveContext.Provider>
  )
}

/**
 * `true` while this section is the one on screen. A section uses it to gate
 * polling and background revalidation; it must NOT be used to drop state the
 * user typed.
 */
export function useCodevalancheDesktopSettingsSectionActive(): boolean {
  return useContext(CodevalancheDesktopSettingsSectionActiveContext)
}

