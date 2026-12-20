"use client"

import { useSyncExternalStore } from "react"
import {
  BookOpen, Bot, Box, Briefcase, Building2, Camera, ChartLine, CloudCog, Code, Cpu, Database, FlaskConical, Flame, Folder,
  FolderCode, Gamepad2, GitBranch, Globe, GraduationCap, Heart, Image, Landmark, Layers, Leaf, Map, Monitor, Music, Palette,
  Puzzle, Rocket, Server, ShieldCheck, ShoppingBag, Smartphone, Sparkles, Star, Terminal, Wallet, Workflow, Wrench, Zap,
  type IconComponent as LucideIcon,
} from "@/components/ui/icons"
import { cn } from "@/lib/utils"
import { CodevalancheProjectLucideGlyph, useCodevalancheProjectLucideCatalog } from "@/components/ui/icons"
import {
  codevalancheStudioMonogramPaint,
  readCodevalancheStudioProjectIcons,
  readCodevalancheStudioProjectIconsServerSnapshot,
  subscribeCodevalancheStudioProjectIcons,
  type CodevalancheStudioProjectIcon,
  type CodevalancheStudioProjectIconName,
} from "./codevalancheStudioProjectIcons.ts"

export const CODEVALANCHE_STUDIO_PROJECT_LUCIDE_ICONS: Readonly<Record<CodevalancheStudioProjectIconName, LucideIcon>> = {
  "folder-code": FolderCode, code: Code, terminal: Terminal, globe: Globe, server: Server, database: Database, bot: Bot,
  sparkles: Sparkles, smartphone: Smartphone, monitor: Monitor, "cloud-cog": CloudCog, box: Box, "book-open": BookOpen,
  "flask-conical": FlaskConical, "shield-check": ShieldCheck, rocket: Rocket, "gamepad-2": Gamepad2, music: Music, image: Image,
  "shopping-bag": ShoppingBag, "git-branch": GitBranch, workflow: Workflow, wrench: Wrench, layers: Layers, briefcase: Briefcase,
  "building-2": Building2, heart: Heart, star: Star, zap: Zap, palette: Palette, camera: Camera, map: Map, landmark: Landmark,
  "graduation-cap": GraduationCap, wallet: Wallet, "chart-line": ChartLine, cpu: Cpu, puzzle: Puzzle, leaf: Leaf, flame: Flame,
}

export function useCodevalancheStudioProjectIcons() {
  return useSyncExternalStore(subscribeCodevalancheStudioProjectIcons, readCodevalancheStudioProjectIcons,
    readCodevalancheStudioProjectIconsServerSnapshot)
}

export function useCodevalancheStudioProjectIcon(workspaceId: string): CodevalancheStudioProjectIcon | null {
  return useCodevalancheStudioProjectIcons()[workspaceId] ?? null
}


/**
 * The project's mark. `size` is the box in px. When a project name is supplied,
 * an unset icon is represented by a neutral monogram derived from that name.
 */
export function CodevalancheStudioProjectIconMark(input: { icon: CodevalancheStudioProjectIcon | null; size?: number; className?: string; fallbackName?: string }) {
  const size = input.size ?? 16
  const box = { width: size, height: size }
  const icon = input.icon
  if (!icon) {
    const words = input.fallbackName?.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
    const initials = words.slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()
    if (initials) return <span aria-hidden data-testid="project-icon-automatic" dir="auto"
      className={cn("inline-flex shrink-0 items-center justify-center rounded-[22%] font-semibold leading-none", input.className)}
      style={{ ...box, fontSize: size * (words.length > 1 ? 0.4 : 0.48), color: "var(--cv-fg-secondary)", background: "var(--cv-surface-hover)", boxShadow: "inset 0 0 0 1px var(--cv-border-subtle)" }}>{initials}</span>
    return <Folder aria-hidden data-testid="project-icon-default" className={cn("shrink-0 text-[var(--cv-fg-muted)]", input.className)}
      style={{ width: size * 0.875, height: size * 0.875 }} />
  }
  if (icon.kind === "emoji") {
    return <span aria-hidden data-testid="project-icon-emoji" className={cn("inline-flex shrink-0 items-center justify-center leading-none", input.className)}
      style={{ ...box, fontSize: size * 0.82 }}>{icon.emoji}</span>
  }
  if (icon.kind === "monogram") {
    return <span aria-hidden data-testid="project-icon-monogram"
      className={cn("inline-flex shrink-0 items-center justify-center rounded-[22%] font-semibold leading-none tracking-tight", input.className)}
      style={{ ...box, ...codevalancheStudioMonogramPaint(icon.color), fontSize: size * (icon.letters.length > 1 ? 0.44 : 0.56) }}>{icon.letters}</span>
  }
  const Icon = CODEVALANCHE_STUDIO_PROJECT_LUCIDE_ICONS[icon.name]
  if (Icon) return <Icon aria-hidden data-testid="project-icon-lucide" className={cn("shrink-0", input.className)}
    style={{ width: size * 0.875, height: size * 0.875, color: icon.color }} />
  return <LazyProjectIcon name={icon.name} color={icon.color} size={size} className={input.className} />
}

function LazyProjectIcon(input: { name: string; color: string; size: number; className?: string }) {
  const { catalog } = useCodevalancheProjectLucideCatalog(true)
  if (!catalog) return <Folder aria-hidden data-testid="project-icon-default" className={cn("shrink-0 text-[var(--cv-fg-muted)]", input.className)} style={{ width: input.size * 0.875, height: input.size * 0.875 }} />
  return <CodevalancheProjectLucideGlyph name={input.name} catalog={catalog} testId="project-icon-lucide" className={cn("shrink-0", input.className)}
    style={{ width: input.size * 0.875, height: input.size * 0.875, color: input.color }} />
}

/** The mark of one project, live: changing it anywhere redraws it everywhere. */
export function CodevalancheStudioProjectIcon(input: { workspaceId: string; size?: number; className?: string; fallbackName?: string }) {
  const icon = useCodevalancheStudioProjectIcon(input.workspaceId)
  return <CodevalancheStudioProjectIconMark icon={icon} size={input.size} className={input.className} fallbackName={input.fallbackName} />
}
