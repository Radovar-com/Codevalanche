import type React from 'react'
import type { Metadata } from 'next'
import '@/app/globals.css'
import { codevalancheFont } from '@/app/_fonts/codevalancheFont'
import { branding } from '@/lib/branding/config'
import { ThemeScript } from '@/lib/theme-script'
import { staticStudioSessionWarmupScript } from '../components/staticStudioSessionWarmup'
import { StaticApplicationProviders } from '../components/StaticApplicationProviders'
import { getEnvironment } from '@/lib/config/environment.ts'

export const metadata: Metadata = {
  title: branding.productName,
  description: `${branding.productName} - one desktop app for your AI coding agents`,
  generator: branding.generator,
  icons: {
    icon: [
      ...(branding.favicon.svg ? [{ url: branding.favicon.svg, type: 'image/svg+xml' }] : []),
      { url: branding.favicon.png192, sizes: '192x192', type: 'image/png' },
      { url: branding.favicon.png512, sizes: '512x512', type: 'image/png' },
    ],
    apple: branding.favicon.appleTouch,
  },
}

const brandStyle = {
  '--brand-primary-color': branding.primaryColor,
  '--brand-accent-color': branding.accentColor,
  '--brand-font-family': branding.fontFamily,
  fontFamily: 'var(--brand-font-family)',
} as React.CSSProperties

export default function StaticStudioRootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang={branding.defaultLocale} data-brand={branding.productSlug} data-codevalanche-node-on-demand="1"
      className={codevalancheFont.variable} style={brandStyle} suppressHydrationWarning>
      <head><ThemeScript />{getEnvironment().CODEVALANCHE_STUDIO_FAST_BOOT !== '0' ? <script dangerouslySetInnerHTML={{ __html: staticStudioSessionWarmupScript }} /> : null}</head>
      <body className="antialiased">
        <StaticApplicationProviders fastBoot={getEnvironment().CODEVALANCHE_STUDIO_FAST_BOOT !== '0'}>{children}</StaticApplicationProviders>
      </body>
    </html>
  )
}
