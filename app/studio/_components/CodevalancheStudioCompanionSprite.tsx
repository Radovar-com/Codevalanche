"use client"

/**
 * Codevalanche Companion — smooth illustrated pets and imported pixel sheets.
 *
 * DECORATIVE, AND SAYS SO. The sprite carries `aria-hidden`; a screen reader
 * that announced "blue slime, bouncing" over the composer would be describing
 * furniture. Everything a keyboard or a screen reader can DO with the companion
 * lives on the buttons that wrap it, and those carry real labels.
 *
 * Built-ins use transparent illustrated atlases with open and closed eyes.
 * Both states stay mounted to avoid decoding flashes during a blink. Imported
 * sheets retain their original pixel sampling and six-row animation contract.
 */

import { useId } from "react"

import {
  companionCustomSheetMoodRow,
  projectCompanionCustomSheetCell,
  type CompanionCustomSheetGeometry,
} from "@/lib/companion/companionCustomSprite"
import type { CompanionSpriteFrame } from "@/lib/companion/companionPetSprites"
import { COMPANION_CUSTOM_PET_ID } from "@/lib/companion/companionPetCatalog"
import type { CompanionMood } from "@/lib/companion/companionPetMood"

type ArtBounds = readonly [x: number, y: number, width: number, height: number]

// Each pose is registered to the same footprint. Bounds exclude the transparent
// gutters; the legacy ID preserves the ninja's existing preference and scores.
type ArtPoses = readonly [ArtBounds, ArtBounds]
const ART: Readonly<Record<string, ArtPoses>> & { readonly crownling: ArtPoses } = {
  crownling: [[108, 82, 272, 306], [110, 56, 278, 310]],
  drip: [[436, 98, 408, 338], [420, 96, 436, 352]],
  ember: [[838, 52, 398, 386], [824, 44, 430, 408]],
  hoot: [[8, 454, 432, 362], [0, 450, 448, 370]],
  boulder: [[422, 524, 432, 284], [418, 520, 444, 292]],
  sprout: [[872, 464, 382, 356], [868, 460, 386, 364]],
  stackbot: [[70, 838, 300, 346], [70, 812, 310, 360]],
  gremlin: [[450, 860, 346, 322], [456, 836, 358, 336]],
  nullghost: [[878, 878, 298, 304], [892, 858, 310, 314]],
}

const ATLASES = [
  { href: "/companions/companions-open.png", width: 1254, height: 1254 },
  { href: "/companions/companions-closed.png", width: 1278, height: 1230 },
] as const

// New identities use their own art; the other four keep their exact original poses.
const ORIGINAL_ATLASES = [
  { href: "/companions/originals-open.png", width: 1254, height: 1254 },
  { href: "/companions/originals-closed.png", width: 1254, height: 1254 },
] as const
const REPLACED_PETS = new Set(["drip", "ember", "hoot", "boulder", "sprout"])

export type CodevalancheStudioCompanionSpriteProps = {
  readonly petId: string
  readonly mood: CompanionMood
  readonly frame: CompanionSpriteFrame
  readonly frameIndex: number
  /** Rendered height in CSS pixels. 48-64 reads best on the composer. */
  readonly size: number
  readonly customSprite?: string | null
  readonly customGeometry?: CompanionCustomSheetGeometry | null
}

export function CodevalancheStudioCompanionSprite(props: CodevalancheStudioCompanionSpriteProps) {
  const clipId = useId().replace(/:/g, "")
  const isCustom = props.petId === COMPANION_CUSTOM_PET_ID && Boolean(props.customSprite)

  if (isCustom && props.customSprite && props.customGeometry) {
    const cell = projectCompanionCustomSheetCell({
      geometry: props.customGeometry,
      moodRow: companionCustomSheetMoodRow(props.mood),
      frame: props.frameIndex,
      renderedSize: props.size,
    })
    return (
      <div
        aria-hidden="true"
        data-testid="codevalanche-companion-sprite"
        data-companion-pet={props.petId}
        data-companion-mood={props.mood}
        style={{
          width: props.size,
          height: props.size,
          backgroundImage: `url("${props.customSprite}")`,
          backgroundSize: cell.backgroundSize,
          backgroundPosition: cell.backgroundPosition,
          backgroundRepeat: "no-repeat",
          imageRendering: "pixelated",
        }}
      />
    )
  }

  const poses = Object.hasOwn(ART, props.petId) ? ART[props.petId] ?? ART.crownling : ART.crownling
  const open = poses[0]
  const footprint = Math.max(open[2], open[3])
  const width = 88 * open[2] / footprint
  const height = 88 * open[3] / footprint
  const closed = props.frame.eyes === "closed"

  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-testid="codevalanche-companion-sprite"
      data-companion-pet={props.petId}
      data-companion-mood={props.mood}
      width={props.size}
      height={props.size}
      viewBox="0 0 100 100"
      shapeRendering="geometricPrecision"
      className="block overflow-visible"
    >
      <g transform={`translate(${props.frame.dx * 3} ${props.frame.dy * 3})`}>
        {(REPLACED_PETS.has(props.petId) ? ORIGINAL_ATLASES : ATLASES).map((atlas, index) => (
          <svg
            key={atlas.href}
            x={(100 - width) / 2}
            y={94 - height}
            width={width}
            height={height}
            viewBox={poses[index === 0 ? 0 : 1].join(" ")}
            preserveAspectRatio="none"
            overflow="hidden"
            opacity={closed === (index === 1) ? 1 : 0}
          >
            <defs>
              <clipPath id={`${clipId}-${index}`}>
                {props.petId === "hoot" ? (
                  <path d={index === 0 ? "M8 454H440V610L412 675V816H8Z" : "M0 450H448V610L416 675V820H0Z"} />
                ) : props.petId === "boulder" ? (
                  <path d="M540 520H862V812H418V625H452V552H540Z" />
                ) : <rect x={poses[index === 0 ? 0 : 1][0]} y={poses[index === 0 ? 0 : 1][1]} width={poses[index === 0 ? 0 : 1][2]} height={poses[index === 0 ? 0 : 1][3]} />}
              </clipPath>
            </defs>
            <image href={atlas.href} width={atlas.width} height={atlas.height} clipPath={`url(#${clipId}-${index})`} />
          </svg>
        ))}
      </g>
      {props.frame.decoration.length > 0 && props.mood === "waiting" ? (
        <g stroke="var(--cv-color-companion-coat)" strokeWidth="4" strokeLinecap="round">
          <path d="M89 8v12" />
          <circle cx="89" cy="28" r="1" fill="var(--cv-color-companion-coat)" />
        </g>
      ) : null}
      {props.frame.decoration.length > 0 && props.mood === "asleep" ? (
        <path d="M80 14h12L80 26h12" fill="none" stroke="var(--cv-color-companion-sparkle)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" transform={`translate(0 ${props.frame.dy * -3})`} />
      ) : null}
      {props.mood === "celebrate" ? props.frame.decoration.map((spark, index) => (
        <path key={index} d="M0-5Q1-1 5 0Q1 1 0 5Q-1 1-5 0Q-1-1 0-5" fill={spark.color} transform={`translate(${spark.x * 6.25} ${spark.y * 6.25})`} />
      )) : null}
    </svg>
  )
}
