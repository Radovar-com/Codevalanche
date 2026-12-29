import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCallback, useState } from "react"
import { ArrowLeft, ArrowRight, Check, Columns2, Download, FileUp, Film, Pause, Pin, Play,
  Plus, RefreshCcw, RotateCcw, RotateCw, Save, Sparkles, Volume2, VolumeX, X } from "../../../../components/ui/icons/definitions"
import { filmColors } from "../../../../lib/desktop/video/demoMotion.ts"
import type { MixPlatform } from "../../../../lib/desktop/video/model.ts"
import { mixUiWords as words, type MixUiWords as Words } from "../../../../lib/localization/mixUi.ts"
export { words, type Words }
export const names = { tiktok: "TikTok", reels: "Instagram Reels", shorts: "YouTube Shorts", youtube: "YouTube" }
export const platforms: MixPlatform[] = ["tiktok", "reels", "shorts", "youtube"]
export const ratio = (platform: MixPlatform) => platform === "youtube" ? "16:9" : "9:16"

type ChoiceProps = {
  value: string, change: (value: string) => void, groups: { label?: string, options: (readonly [value: string, label: string])[] }[]
  disabled?: boolean, placeholder?: string, "aria-label"?: string, "data-testid"?: string
}
// One value from a list. An empty value shows the placeholder, for a list that adds something each time.
export function Choice({ value, change, groups, disabled, placeholder, ...trigger }: ChoiceProps) {
  const [modal, setModal] = useState<HTMLElement | null>(null)
  const find = useCallback((node: HTMLElement | null) => setModal(node?.closest("dialog") ?? null), [])
  return <Select value={value} onValueChange={change} disabled={disabled}>
    <SelectTrigger ref={find} className="cvcut-choice" {...trigger}><SelectValue placeholder={placeholder}/></SelectTrigger>
    <SelectContent container={modal ?? undefined}>{groups.map((group, i) => <SelectGroup key={i}>
      {group.label && <SelectLabel>{group.label}</SelectLabel>}
      {group.options.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
    </SelectGroup>)}</SelectContent>
  </Select>
}

// Local SVG paths from Simple Icons 14.15.0 (CC0). No remote assets at runtime.
const marks = {
  tiktok:"M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z",
  shorts:"m18.931 9.99-1.441-.601 1.717-.913a4.48 4.48 0 0 0 1.874-6.078 4.506 4.506 0 0 0-6.09-1.874L4.792 5.929a4.504 4.504 0 0 0-2.402 4.193 4.521 4.521 0 0 0 2.666 3.904c.036.012 1.442.6 1.442.6l-1.706.901a4.51 4.51 0 0 0-2.369 3.967A4.528 4.528 0 0 0 6.93 24c.725 0 1.437-.174 2.08-.508l10.21-5.406a4.494 4.494 0 0 0 2.39-4.192 4.525 4.525 0 0 0-2.678-3.904ZM9.597 15.19V8.824l6.007 3.184z",
  youtube:"M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z",
}
export function PlatformMark({platform:p}:{platform:MixPlatform}) {
  return <svg className="cvcut-mark" data-brand={p} aria-hidden="true" focusable="false" width="20" height="20" viewBox="0 0 24 24">
    {p==="tiktok" ? <>
      <path d={marks[p]} transform="translate(-.95 -.6)" fill={filmColors.tiktokCyan}/>
      <path d={marks[p]} transform="translate(.95 .6)" fill={filmColors.tiktokRed}/>
      <path d={marks[p]} fill="currentColor"/>
    </> : p==="reels" ? <g fill="none" stroke="currentColor" strokeWidth="2">
      <rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17" cy="7" r=".6" fill="currentColor"/>
    </g> : <>
      <rect x="7" y="7" width="10" height="10" rx="3" fill="white"/>
      <path d={marks[p]} fill={filmColors.youtubeRed} fillRule="evenodd"/>
    </>}
  </svg>
}

const glyphs = {
  undo: RotateCcw, redo: RotateCw, close: X, left: ArrowLeft, right: ArrowRight, film: Film,
  cut: Columns2, file: FileUp, mark: Pin, play: Play, pause: Pause, add: Plus, save: Download,
  check: Check, agent: Sparkles, reset: RefreshCcw, sound: Volume2, muted: VolumeX, project: Save,
}
// `turns`: an arrow along the reading direction, mirrored in right-to-left languages. The timeline's arrows stay as they are.
export function Glyph({ name, turns }: { name: keyof typeof glyphs, turns?: boolean }) {
  const Icon = glyphs[name]
  return <Icon size="md" className={turns ? "rtl:-scale-x-100" : undefined}/>
}

export function Presets({ l, active, select }: { l: Words, active: MixPlatform, select: (v: MixPlatform) => void }) {
  return <div className="cvcut-presets">{platforms.map(platform => <Button variant="native" size="unstyled" key={platform} type="button" aria-pressed={platform===active}
    data-testid={"clip-template-"+platform} onClick={() => select(platform)}>
    <span className={"cvcut-art cvcut-" + platform}><span><img src="/mix/landscape.svg" alt="" draggable={false}/></span></span>
    <bdi className="cvcut-shape" dir="ltr">{ratio(platform)}</bdi>
    {platform===active&&<span className="cvcut-chosen"><Glyph name="check"/></span>}
    <strong><PlatformMark platform={platform}/><bdi>{names[platform]}</bdi></strong>
    <small>{platform === "tiktok" || platform === "reels" ? l("mix.preset.closeUp") : platform === "shorts" ? l("mix.preset.wholeFrame") : l("mix.preset.widescreen")}</small>
  </Button>)}</div>
}

// A number with its unit, in the order and words of the language.
export function inUnit(l: Words, value: number, unit: "minute" | "second" | "millisecond", digits = 0, atLeast = digits) {
  return new Intl.NumberFormat(l.formatLocale, { style: "unit", unit, unitDisplay: "narrow",
    minimumFractionDigits: atLeast, maximumFractionDigits: digits }).format(value)
}
