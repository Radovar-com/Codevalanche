import * as glyphs from "./definitions"
import type { IconCategory, IconProps } from "./icon"

export const ICON_CATEGORIES = [
  "navigation", "composer", "files-git", "approvals-status",
  "actions", "media-voice", "ai-agent", "system",
] as const satisfies readonly IconCategory[]

export type IconName = keyof typeof glyphs
export const ICON_REGISTRY = Object.freeze(
  Object.fromEntries(Object.values(glyphs).map(glyph => [glyph.entry.name, glyph.entry])),
) as { readonly [Name in IconName]: (typeof glyphs)[Name]["entry"] }

export function AppIcon({ name, ...props }: IconProps & { name: IconName }) {
  const Glyph = ICON_REGISTRY[name].component
  return <Glyph {...props} />
}
