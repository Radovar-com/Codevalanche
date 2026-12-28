"use client"

import { useContext, useEffect, useMemo, useState, type ReactNode } from "react"

import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion"
import {
  companionCustomSheetMoodRow,
  inspectCompanionCustomSheetGeometry,
  normalizeCompanionCustomSprite,
} from "@/lib/companion/companionCustomSprite"
import { getCompanionAnimation } from "@/lib/companion/companionPetAnimation"
import { COMPANION_CUSTOM_PET_ID, findCompanionPet } from "@/lib/companion/companionPetCatalog"
import { settingsClient } from "@/lib/desktop/settings/index.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

import { CodevalancheStudioCompanionSprite } from "./CodevalancheStudioCompanionSprite"
import { CodevalancheStudioCompanionSuppressedContext } from "./codevalancheStudioCompanionSuppression"
import { CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT } from "./useCodevalancheStudioCompanionPreference"
import { useCodevalancheStudioCompanionTicker } from "./useCodevalancheStudioCompanionTicker"

type Portrait =
  | { kind: "catalog"; id: string; name: string }
  | { kind: "sheet"; source: string; cell: number; width: number; height: number }

const studioMood = { idle: "idle", thinking: "working", happy: "celebrate" } as const
type ArcadeMood = keyof typeof studioMood

async function readPortrait(): Promise<Portrait | undefined> {
  const result = await settingsClient.fetchCodevalancheDesktopSettings()
  const pet = result.settings.companion
  if (!result.ok || !pet?.enabled) return undefined

  if (pet.petId !== COMPANION_CUSTOM_PET_ID) {
    const entry = findCompanionPet(pet.petId)
    return entry ? { kind: "catalog", id: entry.id, name: entry.name } : undefined
  }

  const source = normalizeCompanionCustomSprite(pet.customSprite)
  if (!source) return undefined
  const image = new window.Image()
  image.src = source
  await image.decode()
  const width = image.naturalWidth
  const height = image.naturalHeight
  const checked = inspectCompanionCustomSheetGeometry({ width, height })
  if (!checked.ok) return undefined
  return { kind: "sheet", source, cell: checked.geometry.cellSize, width, height }
}

function Avatar({ portrait, mood }: { portrait: Portrait; mood: ArcadeMood }) {
  const pose = studioMood[mood]
  const reducedMotion = usePrefersReducedMotion()
  // Keep the Studio cadence and visibility policy. A custom sheet may contain
  // one still or up to eight frames per row, independent of the catalog poses.
  const animation = useMemo(() => {
    const native = getCompanionAnimation(pose)
    if (portrait.kind === "catalog") return native
    const columns = portrait.width / portrait.cell
    const frames = Array.from({ length: columns }, (_, i) => native.frames[i % native.frames.length]!)
    return { ...native, frames }
  }, [portrait, pose])
  const { frame, frameIndex } = useCodevalancheStudioCompanionTicker({ animation, reducedMotion })
  const side = portrait.kind === "sheet" ? portrait.cell : 64
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-arcade-mood={mood}
      data-arcade-frame={frameIndex}
      width="100%"
      height="100%"
      viewBox={portrait.kind === "sheet" ? `0 0 ${side} ${side}` : "-4 -5 72 72"}
      overflow="hidden"
      className="pointer-events-none block"
    >
      {portrait.kind === "catalog" ? (
        <>
          <CodevalancheStudioCompanionSprite petId={portrait.id} mood={pose} frame={frame} frameIndex={frameIndex} size={side} />
          {/* Working and idle share their first pose. Keep the hint visible with motion disabled. */}
          {mood === "thinking" && <g transform="translate(40 -3)" fill="var(--cv-accent-contrast, Canvas)">
            <path d="M7 0H19a7 7 0 0 1 0 14H11l-6 4 1-4A7 7 0 0 1 7 0Z" fill="var(--cv-accent, CanvasText)" />
            <circle cx="7" cy="7" r="1.75"/><circle cx="13" cy="7" r="1.75"/><circle cx="19" cy="7" r="1.75"/>
          </g>}
        </>
      ) : (
        <svg width={side} height={side} overflow="hidden" data-companion-mood={pose}>
          <image
            href={portrait.source}
            x={-frameIndex * side}
            y={-companionCustomSheetMoodRow(pose) * side}
            width={portrait.width}
            height={portrait.height}
            className="[image-rendering:pixelated]"
          />
        </svg>
      )}
    </svg>
  )
}

/** Mount once inside the lazy Arcade host. Only the local React view sees this value. */
export function useArcadeCompanion(): {
  name: string
  avatar: ReactNode
  renderMood: (mood: ArcadeMood) => ReactNode
} | undefined {
  const { t } = useCodevalancheStudioLocalization()
  const suppressed = useContext(CodevalancheStudioCompanionSuppressedContext)
  const [portrait, setPortrait] = useState<Portrait>()

  useEffect(() => {
    if (suppressed) return
    let generation = 0
    const refresh = () => {
      const current = ++generation
      // An older read or a slow PNG decode must never replace a newer choice.
      void readPortrait().then((next) => {
        if (current === generation) setPortrait(next)
      }, () => {
        // Without a readable portrait Arcade draws its own companion.
        if (current === generation) setPortrait(undefined)
      })
    }
    window.addEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, refresh)
    refresh()
    return () => {
      generation++
      window.removeEventListener(CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT, refresh)
    }
  }, [suppressed])

  return useMemo(() => {
    if (suppressed || !portrait) return undefined
    const renderMood = (mood: ArcadeMood) => <Avatar portrait={portrait} mood={mood} />
    return {
      name: portrait.kind === "catalog" ? portrait.name : t("studio.companion.customName"),
      avatar: renderMood("idle"),
      renderMood,
    }
  }, [portrait, suppressed, t])
}
