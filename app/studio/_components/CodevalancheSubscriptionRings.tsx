"use client"

import { useMemo, useState } from "react"

import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { ProviderIcon } from "./ProviderIcon"
import { CodevalancheSubscriptionRingCard } from "./CodevalancheSubscriptionRingCard"
import {
  requestCodevalancheProviderSettingsFocus,
  resolveCodevalancheProviderSettingsFocusTarget,
} from "./codevalancheProviderSettingsFocus"
import { resolveCodevalancheSubscriptionFill } from "./codevalancheSubscriptionRingFill"
import {
  buildAntigravitySubscriptionRing,
  buildCodevalancheSubscriptionRings,
  type CodevalancheSubscriptionRingTrack,
  type CodevalancheSubscriptionRingView,
} from "./codevalancheSubscriptionRingsModel"
import { useCodevalancheSubscriptionUsage } from "./useCodevalancheSubscriptionUsage"

/** The gauge's drawing units; it is drawn at 36 px, so one unit is 1.5 px. */
const RING_VIEWBOX = 24
// Owner, 14 Oct: fine rings, not heavy ones. Two hairline-thin tracks (about
// 2 px on screen) with a clear gap between them and room for the mark inside.
const OUTER_RADIUS = 11.2
const INNER_RADIUS = 8.4
const RING_STROKE = 1.4
// The three SVGs differ in how much of their viewBox they fill and how solid the mark is.
const MARK_SCALE = { claude: 14 / 16, codex: 17 / 16, antigravity: 13 / 16 } as const

/**
 * One small gauge per connected AI subscription account (Claude, Codex), for the
 * foot of the pane bar. The OUTER ring is the weekly window and the INNER ring
 * the 5-hour window; each fills with the share still LEFT, in a colour that
 * grades that share (green, amber under half, red under 20%). The provider's mark
 * sits in the middle. Hovering or focusing a ring opens the card with every
 * window, its reset and its pace; clicking it, or Details in the card, calls
 * `onOpenProviders` after asking Settings > Providers to open THAT account's
 * provider card and focus its row (`codevalancheProviderSettingsFocus.ts`).
 *
 * Self-contained: it reads the shared subscription usage store, draws nothing
 * until at least one account is connected, and needs no props. A ring fades in
 * when its account connects and is simply gone when it signs out: no account,
 * no placeholder.
 */
export function CodevalancheSubscriptionRings(input: {
  /**
   * Where a click on a ring (or on the card's Details) goes: Settings, Providers.
   * The ring has already left the account to focus there when this is called.
   */
  readonly onOpenProviders?: () => void
  readonly className?: string
}) {
  const usage = useCodevalancheSubscriptionUsage()
  const { translator } = useCodevalancheStudioLocalization()
  // The card is read at the moment it opens, so a countdown is never a minute old.
  const [openedAtMs, setOpenedAtMs] = useState(0)
  const nowMs = Math.max(usage.nowMs, openedAtMs)
  const antigravityQuota = usage.facts.usage?.antigravityQuota
  const rings = useMemo(() => {
    const providers = buildCodevalancheSubscriptionRings({
      accounts: usage.accounts,
      nowMs,
      translate: (key, values) => translator.t(key, values),
      formattingLocale: translator.formattingLocale,
    })
    const antigravity = buildAntigravitySubscriptionRing(antigravityQuota, nowMs, translator)
    if (antigravity) providers.push(antigravity)
    return providers
  }, [usage.accounts, antigravityQuota, nowMs, translator])

  if (rings.length === 0) return null
  const onOpenProviders = input.onOpenProviders
  // The request first, then the open: Providers takes it when it mounts, or at
  // once when it is already on screen. No handler, no request left lying around.
  const openProviders = onOpenProviders
    ? (ring: CodevalancheSubscriptionRingView) => {
      const target = ring.provider === "antigravity" ? null : resolveCodevalancheProviderSettingsFocusTarget({ provider: ring.provider, key: ring.key })
      if (target) requestCodevalancheProviderSettingsFocus(target)
      onOpenProviders()
    }
    : undefined
  return (
    <TooltipProvider delayDuration={150} skipDelayDuration={300}>
      <div
        role="group"
        aria-label={translator.t("studio.subscriptions.groupLabel")}
        data-testid="codevalanche-subscription-rings"
        className={cn("flex flex-col items-center gap-2", input.className)}
      >
        {rings.map((ring) => (
          <Tooltip key={ring.key} onOpenChange={(open) => { if (open) setOpenedAtMs(Date.now()) }}>
            <TooltipTrigger asChild>
              <Button
                variant="native"
                size="unstyled"
                type="button"
                aria-label={ring.name}
                data-testid="codevalanche-subscription-ring"
                data-provider={ring.provider}
                data-account={ring.key}
                data-stale={ring.stale ? "true" : undefined}
                onClick={openProviders ? () => openProviders(ring) : undefined}
                className="relative flex size-[var(--cv-control-lg)] shrink-0 items-center justify-center rounded-full motion-safe:animate-[cv-value-in_var(--motion-state)_var(--ease-control)] text-[var(--cv-fg)] hover:bg-[color-mix(in_srgb,var(--cv-fg)_8%,transparent)]"
              >
                <RingGlyph ring={ring} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="left" align="end" variant="surface" className="w-72 max-w-[var(--cv-size-subscription-rings-max-w)]">
              <CodevalancheSubscriptionRingCard
                ring={ring}
                detailsLabel={translator.t("studio.subscriptions.details")}
                noReadingLabel={translator.t("studio.subscriptions.noReading")}
                shownInRingLabel={translator.t("studio.subscriptions.shownInRing")}
                onDetails={openProviders ? () => openProviders(ring) : undefined}
              />
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
    </TooltipProvider>
  )
}

function RingGlyph(input: { readonly ring: CodevalancheSubscriptionRingView }) {
  const { ring } = input
  const markSize = ring.provider === "codex" && !ring.inner
    ? "var(--cv-icon-lg)"
    : `calc(var(--cv-icon) * ${MARK_SCALE[ring.provider]})`
  return (
    <>
      <svg viewBox={`0 0 ${RING_VIEWBOX} ${RING_VIEWBOX}`} className="size-9" aria-hidden="true" focusable="false">
        <RingArc id="outer" radius={OUTER_RADIUS} track={ring.outer} />
        {ring.inner ? <RingArc id="inner" radius={INNER_RADIUS} track={ring.inner} /> : null}
      </svg>
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <ProviderIcon provider={ring.driverId} agentId={ring.agentId} style={{ width: markSize, height: markSize }} />
      </span>
    </>
  )
}

/**
 * A ring that FILLS from twelve o'clock, clockwise, with the share left. No
 * percentage means only the track: an empty ring is an honest "unknown", where a
 * partial arc would be a number nobody reported.
 */
function RingArc(input: { readonly id: "outer" | "inner"; readonly radius: number; readonly track: CodevalancheSubscriptionRingTrack }) {
  const { track, radius } = input
  const center = RING_VIEWBOX / 2
  const circumference = 2 * Math.PI * radius
  const fill = resolveCodevalancheSubscriptionFill(track)
  const left = track.leftPercent === null ? null : Math.max(0, Math.min(100, track.leftPercent))
  // The track is a faint groove, as in the usage app the owner compared it with;
  // a red ring tints its own groove too, so an almost-empty one still reads as red.
  const tinted = !track.stale && track.severity === "danger"
  return (
    <g data-testid={`codevalanche-subscription-ring-${input.id}`} data-left={left ?? undefined} data-severity={track.severity ?? undefined} data-stale={track.stale ? "true" : undefined}>
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={RING_STROKE}
        opacity={tinted ? 0.22 : 0.12}
        style={tinted ? { stroke: fill } : undefined}
      />
      {left === null || left <= 0 ? null : (
        <circle
          data-testid={`codevalanche-subscription-ring-${input.id}-fill`}
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          style={{ stroke: fill }}
          strokeWidth={RING_STROKE}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - left / 100)}
          transform={`rotate(-90 ${center} ${center})`}
          opacity={track.stale ? 0.7 : 1}
          className="transition-[stroke-dashoffset] duration-300"
        />
      )}
    </g>
  )
}
