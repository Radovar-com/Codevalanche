"use client"

import * as React from "react"
import { CodevalancheUiError } from "./ui/uiDomainErrors.ts"

import {
  getCodevalancheAppearanceServerSnapshot,
  getCodevalancheAppearanceSnapshot,
  setCodevalancheAppearancePreference,
  subscribeCodevalancheAppearance,
} from "./ui/codevalancheAppearanceRuntime.ts"
import type { CodevalancheThemePreference, CodevalancheThemeVariant } from "./ui/theme-state.ts"

export type Theme = CodevalancheThemePreference
type ResolvedTheme = CodevalancheThemeVariant

interface ThemeContextType {
  theme: Theme
  resolvedTheme: ResolvedTheme
  setTheme: (theme: Theme) => void
}

const ThemeContext = React.createContext<ThemeContextType | undefined>(undefined)

export function useTheme() {
  const context = React.useContext(ThemeContext)
  if (!context) {
    throw new CodevalancheUiError("theme_provider_missing", "useTheme must be used within a ThemeProvider")
  }
  return context
}

interface ThemeProviderProps {
  children: React.ReactNode
}

/**
 * Compatibility context for the existing Studio controls.
 *
 * The complete appearance state is owned by codevalancheAppearanceRuntime. Keeping a
 * second light/dark-only React state here was the integration fault that made a
 * saved code theme disappear on the next startup.
 */
export function ThemeProvider({ children }: ThemeProviderProps) {
  const snapshot = React.useSyncExternalStore(
    subscribeCodevalancheAppearance,
    getCodevalancheAppearanceSnapshot,
    getCodevalancheAppearanceServerSnapshot,
  )

  return (
    <ThemeContext.Provider
      value={{
        theme: snapshot.state.preference,
        resolvedTheme: snapshot.variant,
        setTheme: setCodevalancheAppearancePreference,
      }}
    >
      {children}
    </ThemeContext.Provider>
  )
}
