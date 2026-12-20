import type React from "react"
import type { Metadata } from "next"
import "./globals.css"
import "./agent-working-motion-companion.css"
import { GlobalProviders } from "./_components/GlobalProviders"
import { codevalancheFont } from "./_fonts/codevalancheFont"
import { branding } from "@/lib/branding/config"
import { ThemeScript } from "@/lib/theme-script"
import { ThemeProvider } from "@/lib/theme-provider"
import { readCodevalancheCspNonce } from "@/lib/security/codevalancheCspNonce.ts"

export const metadata: Metadata = {
  title: branding.productName,
  description: `${branding.productName} - one desktop app for your AI coding agents`,
  generator: branding.generator,
  icons: {
    icon: [
      ...(branding.favicon.svg
        ? [{
          url: branding.favicon.svg,
          type: "image/svg+xml",
        }]
        : []),
      {
        url: branding.favicon.png192,
        sizes: "192x192",
        type: "image/png",
      },
      {
        url: branding.favicon.png512,
        sizes: "512x512",
        type: "image/png",
      },
    ],
    apple: branding.favicon.appleTouch,
  },
}

const brandStyle = {
  "--brand-primary-color": branding.primaryColor,
  "--brand-accent-color": branding.accentColor,
  "--brand-font-family": branding.fontFamily,
  fontFamily: "var(--brand-font-family)",
} as React.CSSProperties

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  // The inline theme boot script runs before hydration, so it must carry this
  // request's CSP nonce (S1-CSP).
  const nonce = await readCodevalancheCspNonce()
  return (
    <html
      lang={branding.defaultLocale}
      data-brand={branding.productSlug}
      className={`${codevalancheFont.variable}`}
      style={brandStyle}
      suppressHydrationWarning
    >
      <head>
        <ThemeScript nonce={nonce} />
      </head>
      <body className="antialiased">
        <ThemeProvider>
          <GlobalProviders>{children}</GlobalProviders>
        </ThemeProvider>
      </body>
    </html>
  )
}
