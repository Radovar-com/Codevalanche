import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ThemeProvider } from '../lib/theme-provider'
import { setCodevalancheAppearancePreference } from '../lib/ui/codevalancheAppearanceRuntime'
import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from '../lib/localization/codevalancheLocalizationRuntime'
import { BrowserRemoteNavigationProvider } from '../lib/browser-remote/browserRemoteNextNavigation'
import { createBrowserRemoteNavigation } from '../lib/browser-remote/browserRemoteNavigation'
import { Spinner } from '../app/_components/Spinner'
import { TooltipProvider } from '../components/ui/tooltip'
import type { WebRemoteLocale } from './localization'
import type { CodevalancheDesktopLocalizationSettings } from '../lib/desktop/localization/codevalancheDesktopLocalizationSettings'

/** Viewer presentation only. Reuses the EXE's language/theme and navigation
 * contexts without installing the legacy browser operation gateway or a PC
 * session. Local preferences can never write the desktop's Settings. */
export function WebRemoteStudioPresentation({ locale, localization, initialTheme, children }: { locale: WebRemoteLocale; localization: CodevalancheDesktopLocalizationSettings; initialTheme?: 'light'|'dark'; children: ReactNode }) {
  const [readyLocale, setReadyLocale] = useState<string | null>(null)
  const navigation = useMemo(() => createBrowserRemoteNavigation({ origin: window.location.origin, entryPath: '/', location: window.location, history: window.history,
    addEventListener: (name, listener) => window.addEventListener(name, listener), removeEventListener: (name, listener) => window.removeEventListener(name, listener) }), [])
  useEffect(() => navigation.install(), [navigation])
  useEffect(() => {
    let current = true
    const restore = installCodevalancheLocalizationSource(async () => ({ settings: localization, writable: true }))
    void refreshCodevalancheLocalization({ invalidate: true }).then(() => { if (current) setReadyLocale(locale) })
    return () => { current = false; restore() }
  }, [locale, localization])
  useEffect(() => { if (initialTheme) setCodevalancheAppearancePreference(initialTheme) }, [initialTheme])
  return <ThemeProvider><BrowserRemoteNavigationProvider navigation={navigation}>
    {readyLocale === locale ? <TooltipProvider>{children}</TooltipProvider> : <Spinner />}
  </BrowserRemoteNavigationProvider></ThemeProvider>
}
