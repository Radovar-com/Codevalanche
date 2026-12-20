export interface BrandingConfig {
  productName: string
  productShortName: string
  /** The workspace's name wherever the product names it, e.g. a tooltip. */
  studioName: string
  productSlug: string
  generator: string
  primaryColor: string
  accentColor: string
  fontFamily: string
  logo: {
    light: string
    dark: string
  }
  favicon: {
    svg?: string
    png192: string
    png512: string
    appleTouch: string
  }
  defaultLocale: string
  defaultCountry: string
  copyright: string
}

export const branding: BrandingConfig = {
  productName: "Codevalanche",
  productShortName: "Codevalanche",
  studioName: "Codevalanche Studio",
  productSlug: "codevalanche",
  generator: "Codevalanche",
  // The mark's purple (BRAND-SPEC-20260905 section 1). It tints the glyph's
  // accent dot and nothing else — never running text, never a control.
  primaryColor: "#6C5CFF",
  // The interactive accent, section 3. Was #4AC3FF, a second accent that put a
  // blue next to the mint everywhere this value is consumed.
  accentColor: "#66EFE6",
  fontFamily: "var(--font-codevalanche, Inter, system-ui, -apple-system, \"Segoe UI\", Roboto, Arial, sans-serif)",
  logo: {
    light: "/codevalanche-logo-light.svg",
    dark: "/codevalanche-logo.svg",
  },
  favicon: {
    svg: "/codevalanche-favicon.svg",
    png192: "/codevalanche-studio-icon-192.png",
    png512: "/codevalanche-studio-icon-512.png",
    appleTouch: "/codevalanche-studio-icon-180.png",
  },
  defaultLocale: "en",
  defaultCountry: "RO",
  copyright: "Copyright 2026 Codevalanche",
}
