import { deriveCodevalancheThemeTokens } from "./theme-derivation.ts"
import type { CodevalancheThemeSeeds, CodevalancheThemeVariant } from "./theme-state.ts"
import { resolveStudioPalette } from "./studio-palette.ts"

export const STUDIO_FIRST_PAINT_SCHEMA_VERSION = 4

export const STUDIO_SURFACE_PROPERTIES = [
  "--cv-palette-card", "--cv-palette-card-edge", "--cv-palette-card-hover-edge", "--cv-palette-selected-edge",
  "--cv-palette-bubble", "--cv-palette-bubble-ink", "--cv-palette-bubble-edge", "--cv-palette-composer-edge",
  "--cv-palette-contrast",
] as const

/** The same projection is used by Studio, its pre-hydration cache and the first launch. */
export function projectStudioTheme(seeds: CodevalancheThemeSeeds, mode: CodevalancheThemeVariant, id: string): Readonly<Record<string, string>> {
  const tokens = deriveCodevalancheThemeTokens(seeds, mode)
  const p = resolveStudioPalette(id, mode, seeds)
  if (!p) return tokens
  const contrast = Math.round(Math.min(100, Math.max(0, seeds.contrast || 0)))
  // Keep the reviewed fills. Move weaker foregrounds and outlines toward the
  // local text colour as the user raises contrast.
  const strengthen = (color: string, amount: number, ink = seeds.ink) =>
    contrast ? `color-mix(in srgb, ${color}, ${ink} calc(var(--cv-palette-contrast) * ${amount}))` : color
  const muted = strengthen(p.muted, 0.3)
  const danger = p.danger ?? (mode === "dark" ? "#f25c66" : "#cc1f2d")
  const success = p.success ?? (mode === "dark" ? "#3fd085" : "#15803d")
  return {
    ...tokens,
    "--ui-bg-page": seeds.surface,
    "--ui-bg-surface": p.header,
    "--ui-bg-surface-2": p.composer,
    "--ui-bg-selected": p.selected,
    "--ui-bg-surface-hover": p.hover,
    "--ui-text-secondary": strengthen(p.secondary, 0.18),
    "--ui-text-muted": muted,
    "--ui-text-placeholder": muted,
    "--ui-ring-focus": seeds.accent,
    "--ui-border-subtle": strengthen(p.line, 0.2),
    "--ui-danger": danger,
    "--ui-danger-text": danger,
    "--destructive": danger,
    "--ui-success": success,
    "--ui-warning": p.warn,
    "--ui-info": p.info,
    "--ui-code-accent": seeds.accent,
    "--ui-code-muted": muted,
    "--ui-code-fg": seeds.ink,
    "--ui-code-bg": p.code,
    "--ui-code-surface-2": p.code,
    "--ui-code-surface": p.composer,
    "--ui-code-border": strengthen(p.line, 0.2),
    "--ui-code-hover-bg": p.hover,
    "--codevalanche-studio-titlebar-fg": seeds.ink,
    "--codevalanche-studio-titlebar-muted": muted,
    "--codevalanche-studio-titlebar-bg": p.chrome,
    "--codevalanche-studio-app-bg": p.chrome,
    "--codevalanche-studio-frame-chrome": p.chrome,
    "--codevalanche-studio-sidebar-bg": p.side,
    "--codevalanche-studio-frame-side": p.side,
    "--codevalanche-studio-frame-task": p.task ?? seeds.surface,
    "--codevalanche-studio-frame-lead": seeds.surface,
    "--codevalanche-studio-panel-bg": seeds.surface,
    "--codevalanche-studio-frame-hairline": strengthen(p.line, 0.2),
    "--codevalanche-studio-frame-selected": p.selected,
    "--codevalanche-studio-frame-accent": seeds.accent,
    "--codevalanche-composer-shelf-bg": p.composer,
    "--codevalanche-neutral-500": muted,
    "--codevalanche-amber": p.warn,
    "--codevalanche-blue": p.info,
    "--codevalanche-teal": seeds.accent,
    "--codevalanche-teal-dark": seeds.accent,
    "--codevalanche-teal-hover": seeds.accent,
    "--codevalanche-magenta": seeds.semantic.skill,
    "--codevalanche-purple": seeds.semantic.skill,
    "--codevalanche-green": success,
    "--codevalanche-red": danger,
    "--codevalanche-red-alt": danger,
    "--cv-palette-contrast": `${contrast}%`,
    "--cv-palette-card": p.card,
    "--cv-palette-card-edge": strengthen(p.cardEdge, 0.23),
    "--cv-palette-card-hover-edge": strengthen(p.hoverEdge, 0.27),
    "--cv-palette-selected-edge": strengthen(p.selectedEdge, 0.18),
    "--cv-palette-bubble": p.bubble,
    "--cv-palette-bubble-ink": p.bubbleInk,
    "--cv-palette-bubble-edge": strengthen(p.bubbleEdge, 0.23, p.bubbleInk),
    "--cv-palette-composer-edge": strengthen(p.composerEdge, 0.25),
  }
}
