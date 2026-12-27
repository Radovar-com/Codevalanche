import { isVisualImageId } from "../../../lib/agent/codevalancheVisualAttachments.ts"

/** The animated ASCII canvases (components/ui/ascii-canvas), selectable as conversation backgrounds. */
export const STUDIO_VISUAL_MOTIONS = ['aurora', 'knot', 'tunnel', 'terrain', 'helix', 'flux'] as const
export type StudioVisualMotion = typeof STUDIO_VISUAL_MOTIONS[number]

/** Curated studio macro photographic project covers served from /covers/*.jpg. */
export const STUDIO_COVER_PRESETS = [
  { id: 'amber-glass', label: 'Amber Silk', src: '/covers/amber-glass.jpg', focalX: 74, focalY: 50, tintRgb: '232, 139, 72' },
  { id: 'sapphire-prism', label: 'Cobalt Glass', src: '/covers/sapphire-prism.jpg', focalX: 72, focalY: 48, tintRgb: '76, 154, 255' },
  { id: 'jade-titanium', label: 'Jade Titanium', src: '/covers/jade-titanium.jpg', focalX: 72, focalY: 50, tintRgb: '47, 191, 143' },
  { id: 'amethyst-opal', label: 'Quartz Opal', src: '/covers/amethyst-opal.jpg', focalX: 72, focalY: 48, tintRgb: '180, 128, 255' },
  { id: 'basalt-bronze', label: 'Bronze Dunes', src: '/covers/basalt-bronze.jpg', focalX: 72, focalY: 48, tintRgb: '218, 152, 86' },
  { id: 'crimson-glass', label: 'Crimson Ember', src: '/covers/crimson-glass.jpg', focalX: 72, focalY: 50, tintRgb: '230, 82, 74' },
  { id: 'nordic-slate', label: 'Nordic Slate', src: '/covers/nordic-slate.jpg', focalX: 72, focalY: 50, tintRgb: '72, 168, 178' },
  { id: 'titanium-silver', label: 'Satin Titanium', src: '/covers/titanium-silver.jpg', focalX: 72, focalY: 50, tintRgb: '184, 190, 200' },
] as const
export type StudioCoverPreset = typeof STUDIO_COVER_PRESETS[number]
export type StudioCoverPresetId = StudioCoverPreset['id']

/** Living 3D-lit volumetric Pro ASCII shaders (ProAsciiCanvas). */
export const STUDIO_PRO_ASCII_VARIANTS = [
  { id: 'amber-dune', label: 'ASCII · Amber Dune', tintRgb: '240, 162, 92' },
  { id: 'orbital-flux', label: 'ASCII · Orbital Flux', tintRgb: '56, 189, 248' },
  { id: 'aurora-prism', label: 'ASCII · Aurora Prism', tintRgb: '192, 132, 252' },
] as const
type StudioProAsciiPreset = typeof STUDIO_PRO_ASCII_VARIANTS[number]
export type StudioProAsciiVariant = StudioProAsciiPreset['id']

export type StudioVisual =
  | { kind: 'none' }
  | { kind: 'preset'; id: StudioCoverPresetId }
  | { kind: 'pro-ascii'; variant: StudioProAsciiVariant }
  | { kind: 'motion'; variant: StudioVisualMotion }
  | { kind: 'image'; id: string }

const presetIds = new Set<string>(STUDIO_COVER_PRESETS.map(p => p.id))
const proAsciiIds = new Set<string>(STUDIO_PRO_ASCII_VARIANTS.map(p => p.id))

export function findStudioCoverPreset(id: StudioCoverPresetId): StudioCoverPreset | undefined {
  return STUDIO_COVER_PRESETS.find(p => p.id === id)
}

/** The static ASCII patterns of 1.1.2x (constellation, waves, grid) were removed on 8 Nov 2026; a saved one is dropped and inherits. */
export function sanitizeStudioAppearance(value: unknown): StudioVisual | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (item.kind === 'none') return { kind: 'none' }
  if (item.kind === 'preset' && typeof item.id === 'string' && presetIds.has(item.id)) return { kind: 'preset', id: item.id as StudioCoverPresetId }
  if (item.kind === 'pro-ascii' && typeof item.variant === 'string' && proAsciiIds.has(item.variant)) return { kind: 'pro-ascii', variant: item.variant as StudioProAsciiVariant }
  if (item.kind === 'motion' && typeof item.variant === 'string' && (STUDIO_VISUAL_MOTIONS as readonly string[]).includes(item.variant)) return { kind: 'motion', variant: item.variant as StudioVisualMotion }
  if (item.kind === 'image' && isVisualImageId(item.id)) return { kind: 'image', id: item.id }
  return null
}

/** Missing override inherits; explicit none prevents inheritance. */
export function resolveConversationBackdrop(project: StudioVisual | null | undefined, conversation: StudioVisual | null | undefined): StudioVisual {
  return conversation ?? project ?? { kind: 'none' }
}
