"use client"

import { useId } from "react"

import {
  ChartColumn as BarChart3,
  Blocks,
  ChartLine,
  Compass,
  Cloud,
  Zap,
  FileText,
  FileType,
  Globe,
  LayoutTemplate,
  MonitorCog,
  Palette,
  Plug,
  Presentation,
  SearchCode,
  Sparkles,
  Table,
  Telescope,
} from "@/components/ui/icons"

import { cn } from "@/lib/utils"

/**
 * 40px rounded tiles, one per catalog id. Brand marks are inline SVG so the
 * tile needs no network and no file under public/; capability icons reuse the
 * app's icon set on a tinted ground so every row reads the same.
 */
const TILE_CLASS = "grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)]"

function BrandTile(input: { background: string; children: React.ReactNode; className?: string }) {
  return (
    <span className={cn(TILE_CLASS, input.className)} style={{ background: input.background }} aria-hidden="true">
      {input.children}
    </span>
  )
}

function CapabilityTile(input: { tone: string; children: React.ReactNode; className?: string }) {
  return (
    <span className={cn(TILE_CLASS, input.className)} style={{ background: input.tone }} aria-hidden="true">
      {input.children}
    </span>
  )
}

export function CodevalancheDesktopPluginIcon(input: { iconId: string; className?: string }) {
  const gradientId = `codevalanche-plugin-lovable-${useId()}`
  switch (input.iconId) {
    case "supabase":
      return <BrandTile background="#10251d" className={input.className}><Zap className="size-[var(--cv-icon)] text-[#3ecf8e]" fill="currentColor" /></BrandTile>
    case "notion":
      return <BrandTile background="#ffffff" className={input.className}><svg viewBox="0 0 24 24" width="20" height="20"><path d="M5 20V4h3l9 12V4h2v16h-3L7 8v12z" fill="#000000" /></svg></BrandTile>
    case "cloudflare":
      return <BrandTile background="#ffffff" className={input.className}><Cloud className="size-[var(--cv-icon)] text-[#f38020]" fill="currentColor" /></BrandTile>
    case "github":
      return (
        <BrandTile background="var(--cv-color-github-surface)" className={input.className}>
          <svg viewBox="0 0 24 24" width="20" height="20" fill="var(--cv-color-brand-on-dark)">
            <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
          </svg>
        </BrandTile>
      )
    case "figma":
      return (
        <BrandTile background="var(--cv-color-brand-surface-light)" className={input.className}>
          <svg viewBox="0 0 24 24" width="20" height="20">
            <path d="M8 24a4 4 0 0 0 4-4v-4H8a4 4 0 0 0 0 8z" fill="var(--cv-color-figma-green)" />
            <path d="M4 12a4 4 0 0 1 4-4h4v8H8a4 4 0 0 1-4-4z" fill="var(--cv-color-figma-purple)" />
            <path d="M4 4a4 4 0 0 1 4-4h4v8H8a4 4 0 0 1-4-4z" fill="var(--cv-color-figma-red)" />
            <path d="M12 0h4a4 4 0 0 1 0 8h-4V0z" fill="var(--cv-color-figma-coral)" />
            <path d="M20 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0z" fill="var(--cv-color-figma-blue)" />
          </svg>
        </BrandTile>
      )
    case "google-drive":
      return (
        <BrandTile background="var(--cv-color-brand-surface-light)" className={input.className}>
          <svg viewBox="0 0 24 24" width="20" height="20">
            <path d="M8 3h8l6 11h-8z" fill="var(--cv-color-drive-yellow)" />
            <path d="M8 3 2 14l3.5 6 6-11z" fill="var(--cv-color-drive-green)" />
            <path d="M2 14h20l-3.5 6h-13z" fill="var(--cv-color-drive-blue)" />
          </svg>
        </BrandTile>
      )
    case "gmail":
      return (
        <BrandTile background="var(--cv-color-brand-surface-light)" className={input.className}>
          <svg viewBox="0 0 24 24" width="20" height="20">
            <path d="M3 19V7.5l4 3v8.5z" fill="var(--cv-color-google-blue)" />
            <path d="M17 10.5l4-3V19h-4z" fill="var(--cv-color-google-green)" />
            <path d="M7 19h10v-2H7z" fill="var(--cv-color-gmail-yellow)" />
            <path d="M3 7.5 5 5l7 5 7-5 2 2.5-9 6.5z" fill="var(--cv-color-google-red)" />
          </svg>
        </BrandTile>
      )
    case "vercel":
      return (
        <BrandTile background="var(--cv-color-vercel-surface)" className={input.className}>
          <svg viewBox="0 0 24 24" width="20" height="20" fill="var(--cv-color-brand-on-dark)">
            <path d="M12 3l10 17H2z" />
          </svg>
        </BrandTile>
      )
    case "lovable":
      return (
        <BrandTile background="var(--cv-color-brand-surface-light)" className={input.className}>
          <svg viewBox="0 0 24 24" width="20" height="20">
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor="var(--cv-color-lovable-gradient-start)" />
                <stop offset="1" stopColor="var(--cv-color-lovable-gradient-end)" />
              </linearGradient>
            </defs>
            <path
              d="M12 21s-7.5-4.6-9.6-9.1C.9 8.7 3.1 5 6.6 5c2 0 3.3 1.1 4.1 2.2.8-1.1 2.1-2.2 4.1-2.2 3.5 0 5.7 3.7 4.2 6.9C19.5 16.4 12 21 12 21z"
              fill={`url(#${gradientId})`}
            />
          </svg>
        </BrandTile>
      )
    case "data-analytics":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-analytics)"><ChartLine size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "code-review":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-review)"><SearchCode size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "frontend-design":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-design)"><Palette size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "deep-research":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-research)"><Telescope size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "documents":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-document)"><FileText size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "spreadsheets":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-spreadsheet)"><Table size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "presentations":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-presentation)"><Presentation size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "pdf":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-pdf)"><FileType size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "template-creator":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-template)"><LayoutTemplate size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "sites":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-site)"><Globe size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "visualize":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-chart)"><BarChart3 size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "computer-use":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-computer)"><MonitorCog size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "browser":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-browser)"><Compass size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "mcp":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-mcp)"><Plug size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    case "skill":
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-skill)"><Sparkles size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
    default:
      return <CapabilityTile className={input.className} tone="var(--cv-color-capability-fallback)"><Blocks size={20} color="var(--cv-color-brand-on-dark)" /></CapabilityTile>
  }
}
