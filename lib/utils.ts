import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

// The platform type scale (globals.css) is expressed as text-platform-* utility
// classes. Stock tailwind-merge cannot know them, so it parses `text-platform-label`
// as a TEXT COLOR and silently drops it whenever a real color like
// `text-[var(--ui-text-primary)]` appears later in the same cn() call — which is
// how surfaces ended up rendering at the browser-default 16px instead of the
// scale. Registering the scale as font-size classes makes them survive color
// merges and correctly conflict with other font-size utilities (text-sm, ...).
const PLATFORM_TYPE_SCALE_CLASSES = [
  "platform-kicker",
  "platform-micro",
  "platform-meta",
  "platform-caption",
  "platform-menu",
  "platform-label",
  "platform-body",
  "platform-body-md",
  "platform-body-lg",
  "platform-title-sm",
  "platform-h3",
  "platform-title",
  "platform-title-lg",
  "platform-h2",
  "platform-title-xl",
  "platform-h1",
  "platform-hero-sm",
  "platform-display",
  "platform-hero",
]

const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      radius: ["cv-control", "cv-panel", "cv-surface", "cv-pill"],
    },
    classGroups: {
      "font-size": [{ text: PLATFORM_TYPE_SCALE_CLASSES }],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
