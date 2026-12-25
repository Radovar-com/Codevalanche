"use client"

import { CodevalancheVitrinaColors } from "./CodevalancheVitrinaColors"
import { CodevalancheIconGallery } from "./CodevalancheIconGallery"
import { CodevalancheConversationGallery, type VitrinaConversationMedia } from "./CodevalancheConversationGallery"
import { CodevalancheVitrinaAppearanceControls } from "./CodevalancheVitrinaAppearanceControls"
import { vitrinaConversationCopy } from "@/lib/localization/codevalancheVitrinaConversationCopy"
import { vitrinaIconCopy } from "@/lib/localization/codevalancheVitrinaIconCopy"
import { CodevalancheAsciiGallery } from "./CodevalancheAsciiGallery"
import { CodevalancheCoverageGallery } from "./CodevalancheCoverageGallery"
import { CodevalancheVitrinaNativeControls } from "./CodevalancheVitrinaNativeControls"
import { CodevalancheSidebarGallery } from "./CodevalancheSidebarGallery"
import { CodevalancheComposerGallery } from "./CodevalancheComposerGallery"
import { CodevalancheWindowGallery } from "./CodevalancheWindowGallery"
import { CodevalancheSettingsGallery } from "./CodevalancheSettingsGallery"
import { CodevalancheVitrinaOnboardingGallery } from "./CodevalancheVitrinaOnboardingGallery"
import { CodevalancheVitrinaUpdatesGallery } from "./CodevalancheVitrinaUpdatesGallery"
import { CodevalancheVitrinaInstallerInventory } from "./CodevalancheVitrinaInstallerInventory"
import { CodevalancheVitrinaActivityGallery } from "./CodevalancheVitrinaActivityGallery"
import { CodevalancheVitrinaHostLoadGallery } from "./CodevalancheVitrinaHostLoadGallery"
import { CodevalancheVitrinaWorkspacePanesGallery } from "./CodevalancheVitrinaWorkspacePanesGallery"
import { CodevalancheVitrinaBoardGallery } from "./CodevalancheVitrinaBoardGallery"
import { CodevalancheVitrinaNavigation } from "./CodevalancheVitrinaNavigation"
import { vitrinaNavigationCopy } from "@/lib/localization/codevalancheVitrinaNavigationCopy"

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { X, Warning, Check, ErrorNotice, StatusPending, Compass, GitMerge, MessageSquare, Moon, RotateCcw, Send  } from "@/components/ui/icons"
import { ChevronDown, FileText, Folder, FolderOpen, Inbox, SquarePen, Pencil, Plus, Search, Settings, Terminal, Trash2  } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Switch } from "@/components/ui/switch"
import { RadioCards } from "@/components/ui/radio-cards"
import { ChoiceList, ChoiceListItem } from "@/components/ui/choice-list"
import { Tabs } from "@/components/ui/tabs"
import { SideTabs } from "@/components/ui/side-tabs"
import { ChipGroup } from "@/components/ui/chip-group"
import { ReactionChips, ReactionPicker } from "@/components/ui/reactions"
import { Breadcrumb } from "@/components/ui/breadcrumb"
import { AnchoredPopover, PropertyList } from "@/components/ui/anchored-popover"
import { Card, CardButton, CardDescription, CardTitle } from "@/components/ui/card"
import { DECISION_SURFACE_ACTIONS_CLASS, DECISION_SURFACE_BODY_CLASS, DecisionButton, DecisionSurface } from "@/components/ui/decision-surface"
import { StatusPill, AgentStatusDot, AgentStatusIcon, type AgentState } from "@/components/ui/status"
import { Banner } from "@/components/ui/banner"
import { LabeledDivider } from "@/components/ui/labeled-divider"
import { EventLine } from "@/components/ui/event-line"
import { EventGroup } from "@/components/ui/event-group"
import { ChatCard, ChatCardChip } from "@/components/ui/chat-card"
import { GrowIn, ShowMore } from "@/components/ui/show-more"
import { CHAT_META_CLASS, CHAT_META_NAME_CLASS, CHAT_TEXT_CLASS, CHAT_TITLE_CLASS } from "@/lib/ui/conversation-styles"
import { FromBox } from "@/components/ui/from-box"
import { DigestCard, DigestCardRow } from "@/components/ui/digest-card"
import { BlankSlate } from "@/components/ui/blank-slate"
import { ProgressBar, ProgressRing, SegmentedProgress, type SegmentedProgressSegment } from "@/components/ui/progress"
import { KeyCombo } from "@/components/ui/kbd"
import { IconTile } from "@/components/ui/icon-tile"
import { StepProgress, type StepProgressStep } from "@/components/ui/step-progress"
import { AnimatedNumber } from "@/components/ui/animated-number"
import { TextReveal, TextShimmer } from "@/components/ui/text-effects"
import { CopyButton } from "@/components/ui/copy-button"
import { ConfirmMorph, HoldToConfirm } from "@/components/ui/confirm-actions"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Input } from "@/components/ui/input"
import { useCodevalancheStudioLocalization, formatCodevalancheStudioNumber } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { SearchField } from "@/components/ui/search-field"
import { Checkbox } from "@/components/ui/checkbox"
import { Range } from "@/components/ui/range"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { SimpleTooltip, TooltipProvider } from "@/components/ui/tooltip"
import { SkeletonRegion, SkeletonRow } from "@/components/ui/skeleton"
import { MetricList, MetricRow } from "@/components/ui/metric-list"
import { EmptyState, ErrorState, InlineError, BusyIndicator } from "@/components/ui/screen-states"
import { showUndoToast } from "@/components/ui/toast"
import { AgentPlan, ApprovalCard, ContextMeter, PlanCard, ToolGroup, ToolRow, type PlanStep, type ToolStatus } from "@/components/ui/agent-activity"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import { ComputerUseScreenGlow, ComputerUseStopBar } from "@/components/ui/computer-use-presence"
import { VoiceGlow, VoiceLevelBars, VoiceLiveControl, VoiceStartButton, type VoiceLiveMood } from "@/components/ui/voice-live"
import {
  DropdownMenu,
  DropdownMenuActionRow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemAction,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuSwitchItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

/* The gallery is an internal review tool: its sample words are English, the
   app's default language. The pieces themselves take every word from their
   caller, so nothing here becomes product copy. */

type Speed = "normal" | "slow"

function usePreviewDocument(speed: Speed, reduced: boolean, rtl: boolean) {
  useLayoutEffect(() => {
    // Dialogs, menus and the dock can live outside the gallery through portals.
    const root = document.documentElement
    const originalDirection = root.getAttribute("dir")
    const originalMotion = root.getAttribute("data-cv-motion")
    const computed = getComputedStyle(root)
    const overrides = Array.from(computed).filter(name =>
      /^(?:--motion-\w+|--cv-dur-.+|--cv-spring-.+-dur|--cv-stagger)$/.test(name),
    ).flatMap(name => {
      const time = /^([\d.]+)(ms|s)$/.exec(computed.getPropertyValue(name).trim())
      if (!time || (!reduced && speed === "normal")) return []
      return [{
        name,
        original: root.style.getPropertyValue(name),
        priority: root.style.getPropertyPriority(name),
        preview: reduced ? "0ms" : `${Number(time[1]) * 4}${time[2]}`,
      }]
    })
    root.setAttribute("dir", rtl ? "rtl" : "ltr")
    if (reduced) root.setAttribute("data-cv-motion", "reduced")
    for (const { name, preview } of overrides) root.style.setProperty(name, preview)
    return () => {
      if (originalDirection === null) root.removeAttribute("dir")
      else root.setAttribute("dir", originalDirection)
      if (originalMotion === null) root.removeAttribute("data-cv-motion")
      else root.setAttribute("data-cv-motion", originalMotion)
      for (const { name, original, priority } of overrides) root.style.setProperty(name, original, priority)
    }
  }, [speed, reduced, rtl])
}

/** A chip that explains itself above it: hover or click, Escape or an outside click closes. */
function AnchoredPopoverExample() {
  return <AnchoredPopover label="Included with your message" testId="vitrina-anchored-popover" content={
    <div className="grid gap-3 p-3">
      <p className="text-platform-label font-semibold">Included with your message</p>
      <PropertyList rows={[{ id: "element", name: "Element", value: "<h3 />", mono: true }, { id: "component", name: "Component", value: "PricingCard" }, { id: "text", name: "Text", value: "Choose the plan that fits your team" }]} />
    </div>
  }>
    <Button variant="outline" size="sm">Hover or click me</Button>
  </AnchoredPopover>
}

const REACTION_EXAMPLES = [
  { id: "like", emoji: "👍", label: "Like" }, { id: "heart", emoji: "❤️", label: "Love" },
  { id: "celebrate", emoji: "🎉", label: "Celebrate" }, { id: "eyes", emoji: "👀", label: "Looking" },
]
/** Choose or take back your own; the last chip is somebody else's and only reads. */
function ReactionsExample() {
  const [mine, setMine] = useState<readonly string[]>(["heart"])
  const toggle = (id: string) => setMine(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  return <div className="grid gap-3">
    <ReactionPicker options={REACTION_EXAMPLES.map(item => ({ ...item, selected: mine.includes(item.id) }))} onPick={toggle} />
    <ReactionChips reactions={[
      ...REACTION_EXAMPLES.filter(item => mine.includes(item.id)).map(item => ({ ...item, onRemove: () => toggle(item.id) })),
      { id: "agent-eyes", emoji: "👀", label: "Agent: Looking" },
    ]} />
  </div>
}

/** A side panel's place: the list, then the open file; the first segment goes back. */
function BreadcrumbExample() {
  const [open, setOpen] = useState<string | null>("accounts.svg")
  return <div className="w-full">
    <Breadcrumb ariaLabel="Path" items={open ? [{ id: "root", label: "Artifacts", onSelect: () => setOpen(null) }, { id: "file", label: open, title: open }] : [{ id: "root", label: "Artifacts" }]} />
    {open ? null : <Button variant="outline" size="sm" className="mt-2" onClick={() => setOpen("accounts.svg")}>Open accounts.svg</Button>}
  </div>
}

const VOICE_DEMO_LABELS = { stop: "Stop", stopTitle: "Stop voice mode · Ctrl+Shift+Space", stopVoice: "Stop voice", stopVoiceHint: "Stop voice · your text stays", send: "Send" }
const VOICE_DEMO_MOODS: readonly VoiceLiveMood[] = ["starting", "listening", "thinking", "speaking", "typing"]
/** A level that rises and falls like speech, for the demo only. */
function voiceDemoLevel(): number {
  const t = performance.now() / 1_000
  return Math.max(0, Math.sin(t * 7.3) * 0.12 + Math.sin(t * 2.1) * 0.1)
}

function VoiceLiveDemo() {
  const [face, setFace] = useState<"stop" | "split">("stop")
  return (
    <div className="flex flex-wrap items-center gap-4">
      <VoiceStartButton label="Start voice mode" shortcut="Ctrl+Shift+Space" onClick={() => undefined} />
      <VoiceLiveControl face="stop" mood="listening" readLevel={voiceDemoLevel} labels={VOICE_DEMO_LABELS} onStop={() => undefined} />
      <VoiceLiveControl face="stop" mood="speaking" readLevel={voiceDemoLevel} labels={VOICE_DEMO_LABELS} onStop={() => undefined} />
      <VoiceLiveControl face="split" mood="typing" readLevel={voiceDemoLevel} labels={VOICE_DEMO_LABELS} onStop={() => undefined} />
      <Button size="sm" variant="outline" type="button" onClick={() => setFace(current => current === "stop" ? "split" : "stop")}>Morph in place</Button>
      <VoiceLiveControl face={face} mood={face === "stop" ? "listening" : "typing"} readLevel={voiceDemoLevel} labels={VOICE_DEMO_LABELS} onStop={() => undefined} />
    </div>
  )
}

function VoiceGlowDemo() {
  const [mood, setMood] = useState<VoiceLiveMood>("listening")
  return (
    <div className="grid w-full gap-3">
      <SegmentedControl ariaLabel="Voice state" value={mood} onValueChange={value => setMood(value as VoiceLiveMood)}
        options={[...VOICE_DEMO_MOODS, "off" as const].map(value => ({ value, label: value }))} />
      <div className="relative flex h-56 flex-col justify-end overflow-hidden rounded-[var(--cv-radius-surface)] bg-[var(--cv-surface)] p-4">
        <VoiceGlow mood={mood} readLevel={voiceDemoLevel} />
        <div className="relative flex items-center justify-between rounded-[var(--cv-radius-surface)] border border-[var(--cv-border)] bg-[var(--cv-surface-raised)] px-3 py-2 text-platform-body text-[var(--cv-fg-muted)]">
          Listening…
          <VoiceLevelBars mood={mood} readLevel={voiceDemoLevel} />
        </div>
      </div>
    </div>
  )
}

function Section({ id, title, note, children }: { id: string; title: string; note?: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="grid gap-3">
      <div className="grid gap-1">
        <h2 id={`${id}-title`} className="text-platform-title-sm font-semibold text-[var(--cv-fg)]">{title}</h2>
        {note ? <p className="max-w-prose text-platform-caption text-[var(--cv-fg-muted)]">{note}</p> : null}
      </div>
      <div className={id === "basics" ? "grid min-w-0 grid-cols-12 items-start gap-3" : "grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr))]"}>{children}</div>
    </section>
  )
}

/**
 * A collapsible row: the chevron sits on the label's cap-height middle at any size, open or closed.
 * The first row is a control drawn as text (`cv-text-target`): its line stays one text line tall and
 * the 24px target is laid over it.
 */
function DisclosureChevronDemo() {
  const [open, setOpen] = useState(false)
  return (
    <div className="grid justify-items-start gap-2">
      <Button variant="native" size="unstyled" type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className="cv-text-target inline-flex items-center gap-1 text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]">
        <span>Worked for 21s</span><DisclosureChevron open={open} />
      </Button>
      <Button variant="native" size="unstyled" type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className="cv-text-target inline-flex items-center gap-1 text-platform-body leading-[calc(22/14)]">
        <span>Ran 4 commands</span><DisclosureChevron open={open} size="sm" />
      </Button>
    </div>
  )
}

function GalleryShowMore() {
  const [open, setOpen] = useState(false)
  return <div className="grid w-full">
    <ShowMore open={open} aria-controls="vitrina-show-more-content" onClick={() => setOpen(value => !value)}>{open ? "Show less" : "Show all"}</ShowMore>
    <GrowIn id="vitrina-show-more-content" open={open}>
      <p className={`pt-2 ${CHAT_META_CLASS}`}>The same words-then-chevron button opens clamped text, a long list, a trace and folded code.</p>
    </GrowIn>
  </div>
}

function Piece({ name, file, children, wide = false, natural = false }: { name: string; file: string; children: ReactNode; wide?: boolean; natural?: boolean }) {
  const id = `example-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")}`
  return (
    <Card id={id} data-vitrina-example={file} padding="none"
      className={`scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))] target:ring-1 target:ring-[var(--cv-border)] ${wide ? "[grid-column:1/-1]" : ""}`}>
      <div className="flex items-baseline justify-between gap-3 border-b border-[var(--cv-border-subtle)] px-4 py-2">
        <CardTitle data-vitrina-example-title className="shrink-0 whitespace-nowrap text-platform-label">{name}</CardTitle>
        <code title={file} className="min-w-0 truncate font-mono text-platform-caption text-[var(--cv-fg-muted)]">{file}</code>
      </div>
      <div className={`flex min-w-0 flex-wrap items-center gap-3 p-4 ${natural ? "" : "min-h-28"}`}>{children}</div>
    </Card>
  )
}

const TOOLS: readonly { key: string; mark: ReactNode; title: string; detail: string; meta: string }[] = [
  { key: "read", mark: <FileText />, title: "Read", detail: "app/studio/settings/page.tsx", meta: "0.4 s" },
  { key: "search", mark: <Search />, title: "Search", detail: "\"rounded-[var(--cv-radius-control)]\" in 38 files", meta: "0.9 s" },
  { key: "edit", mark: <Pencil />, title: "Edit", detail: "components/ui/card.tsx", meta: "1.6 s" },
  { key: "run", mark: <Terminal />, title: "Run", detail: "npm run typecheck", meta: "1.3 s" },
]

function ToolRunDemo() {
  const [count, setCount] = useState(0)
  const [doneCount, setDoneCount] = useState(0)
  const [running, setRunning] = useState(false)
  const timers = useRef<ReturnType<typeof setTimeout>[]>([])
  useEffect(() => () => timers.current.forEach(clearTimeout), [])
  function run() {
    timers.current.forEach(clearTimeout)
    timers.current = []
    setCount(0); setDoneCount(0); setRunning(true)
    TOOLS.forEach((_, index) => {
      timers.current.push(setTimeout(() => setCount(index + 1), index * 900))
      timers.current.push(setTimeout(() => setDoneCount(index + 1), index * 900 + 700))
    })
    timers.current.push(setTimeout(() => setRunning(false), TOOLS.length * 900))
  }
  const shown = TOOLS.slice(0, count)
  const finished = !running && count === TOOLS.length
  return (
    <div className="grid w-full gap-3">
      <ToolGroup
        active={running}
        title={finished ? "Used 4 tools" : count === 0 ? "Ready" : `Using ${count} ${count === 1 ? "tool" : "tools"}`}
        meta={finished ? "· 4.2 s" : undefined}
        marks={shown.map(tool => ({ key: tool.key, node: tool.mark }))}
      >
        {shown.map((tool, index) => {
          const status: ToolStatus = index < doneCount ? "done" : "running"
          return (
            <ToolRow
              key={tool.key}
              status={status}
              title={tool.title}
              detail={tool.detail}
              meta={status === "done" ? tool.meta : undefined}
              expandLabel="Show input and output"
              collapseLabel="Hide input and output"
              details={<pre className="whitespace-pre-wrap font-mono text-platform-caption">{`$ ${tool.title.toLowerCase()} ${tool.detail}\n→ ok`}</pre>}
            />
          )
        })}
      </ToolGroup>
      {running ? null : <div><Button size="sm" onClick={run}>{count ? "Run again" : "Start the agent"}</Button></div>}
    </div>
  )
}

const PLAN = ["Read the Settings screen", "Find hand-written colors", "Swap them for shared colors", "Check the dark theme"]

function PlanDemo() {
  const [at, setAt] = useState(-1)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  useEffect(() => () => { if (timer.current) clearInterval(timer.current) }, [])
  function run() {
    if (timer.current) clearInterval(timer.current)
    setAt(0)
    timer.current = setInterval(() => setAt(value => {
      if (value >= PLAN.length) { if (timer.current) clearInterval(timer.current); return value }
      return value + 1
    }), 1000)
  }
  const steps: PlanStep[] = PLAN.map((label, index) => ({ id: String(index), label, status: index < at ? "done" : index === at ? "current" : "pending" }))
  return (
    <div className="grid w-full gap-3">
      <AgentPlan steps={steps} label="Plan" />
      <div><Button size="sm" variant="outline" onClick={run}>Run the plan</Button></div>
    </div>
  )
}

function ApprovalDemo() {
  const [round, setRound] = useState(0)
  const [answer, setAnswer] = useState<"allowed" | "denied" | null>(null)
  return (
    <div className="grid w-full gap-3">
      {round > 0 ? (
        <ApprovalCard
          key={round}
          actions={answer === null ? (
            <>
              <Button size="sm" variant="outline" onClick={() => setAnswer("denied")}>Deny</Button>
              <Button size="sm" onClick={() => setAnswer("allowed")}>Allow once</Button>
            </>
          ) : (
            <StatusPill tone={answer === "allowed" ? "success" : "neutral"} dot>{answer === "allowed" ? "Allowed once" : "Denied · the agent will find another way"}</StatusPill>
          )}
        >
          Claude wants to run <code className="font-mono text-platform-caption">npm install sonner</code> in <strong>Creator</strong>.
        </ApprovalCard>
      ) : null}
      <div><Button size="sm" variant="outline" onClick={() => { setAnswer(null); setRound(value => value + 1) }}>The agent asks</Button></div>
    </div>
  )
}

function AgentStatesDemo() {
  const cycle: readonly AgentState[] = ["working", "done", "working", "error"]
  const [index, setIndex] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setIndex(value => (value + 1) % cycle.length), 2600)
    return () => clearInterval(id)
  }, [cycle.length])
  const names: Record<AgentState, string> = { idle: "Idle", working: "Working", waiting: "Waiting for you", done: "Done", error: "Error" }
  const rows: readonly { who: string; state: AgentState }[] = [
    { who: "Claude", state: cycle[index] ?? "working" },
    { who: "Codex", state: "waiting" },
    { who: "Gemini", state: "done" },
    { who: "Local model", state: "idle" },
  ]
  return (
    <div className="grid w-full gap-2">
      {rows.map(row => (
        <div key={row.who} className="flex items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-3 py-2 text-platform-label">
          <AgentStatusDot state={row.state} decorative />
          <AgentStatusIcon state={row.state} decorative />
          <span className="font-semibold text-[var(--cv-fg)]">{row.who}</span>
          <span className="ms-auto text-platform-caption text-[var(--cv-fg-muted)]">{names[row.state]}</span>
        </div>
      ))}
    </div>
  )
}


/** `Input variant="bare"` inside a container that owns the chrome and the focus ring. */
function BareFieldDemo(input: { value: string; onValueChange: (value: string) => void; disabled?: boolean }) {
  const { t } = useCodevalancheStudioLocalization()
  const label = t("studio.boards.searchProjects")
  return <label className="cv-field-surface flex h-[var(--cv-control-md)] items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] px-3 text-platform-label has-[:disabled]:opacity-60">
    <Search aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
    <Input variant="bare" type="search" className="flex-1" value={input.value} disabled={input.disabled} placeholder={label} aria-label={label} onChange={event => input.onValueChange(event.target.value)} />
  </label>
}

function StepProgressDemo() {
  const names = ["Your AI", "Project", "First task", "Done"]
  const [current, setCurrent] = useState(1)
  const steps: StepProgressStep[] = names.map((name, index) => ({
    id: String(index),
    label: `Step ${index + 1} of ${names.length}: ${name}${index === current ? ", current step" : ""}`,
    state: index < current ? "done" : index === current ? "current" : "upcoming",
  }))
  return <Piece name="Steps" file="step-progress.tsx · StepProgress">
    <div className="grid w-full gap-3">
      <div className="flex items-center gap-3">
        <StepProgress steps={steps} ariaLabel="Setup steps" onSelect={(id) => setCurrent(Number(id))} />
        <span className="text-platform-caption text-[var(--cv-fg-secondary)]">{names[current]}</span>
      </div>
      <div className="flex items-center gap-3">
        <StepProgress steps={steps} ariaLabel={`Step ${current + 1} of ${names.length}`} />
        <span className="text-platform-caption text-[var(--cv-fg-muted)]">Read-only: one image with one name.</span>
      </div>
    </div>
  </Piece>
}

function SegmentedProgressDemo() {
  const { t } = useCodevalancheStudioLocalization()
  const segments: SegmentedProgressSegment[] = [
    { id: "pending", label: t("studio.projects.overview.status.pending"), count: 3, tone: "neutral" },
    { id: "working", label: t("studio.projects.overview.status.working"), count: 4, tone: "accent" },
    { id: "needs_user", label: t("studio.projects.overview.status.needs_user"), count: 1, tone: "warning" },
    { id: "completed", label: t("studio.projects.overview.status.completed"), count: 5, tone: "success" },
    { id: "failed", label: t("studio.projects.overview.status.failed"), count: 0, tone: "danger" },
    { id: "cancelled", label: t("studio.projects.overview.status.cancelled"), count: 1, tone: "neutral" },
    { id: "resolved", label: t("studio.projects.overview.status.resolved"), count: 2, tone: "info" },
    { id: "idle", label: t("studio.projects.overview.status.idle"), count: 0, tone: "neutral" },
  ]
  return <Piece name={t("studio.core.tasks")} file="progress.tsx · SegmentedProgress"><SegmentedProgress label={t("studio.core.tasks")} total={16} totalLabel={t("studio.projects.usage.total")} segments={segments} formatCount={formatCodevalancheStudioNumber} /></Piece>
}

/** A menu that holds settings: sections, one choice, a sub-list, a switch, a row action. */
function SettingsMenuExample() {
  const [open, setOpen] = useState(false)
  const [mic, setMic] = useState("realtek")
  const [language, setLanguage] = useState("auto")
  const [hold, setHold] = useState(false)
  const [voice, setVoice] = useState("female")
  const [played, setPlayed] = useState<string | null>(null)
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm">Microphone menu<ChevronDown aria-hidden="true" className="cv-chevron" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-72">
        <DropdownMenuLabel>Microphone for dictation and voice mode</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={mic} onValueChange={setMic}>
          <DropdownMenuRadioItem value="realtek">Microphone (Realtek(R) Audio)</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="usb">USB microphone</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Dictation language<span className="ms-auto text-platform-caption text-[var(--cv-fg-muted)]">{language === "auto" ? "Auto" : "Română"}</span></DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup value={language} onValueChange={setLanguage}>
                <DropdownMenuRadioItem value="auto">Detect automatically</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="ro">Română</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
        <DropdownMenuSwitchItem checked={hold} onCheckedChange={setHold} description="Press and hold the microphone to talk, let go to stop.">Hold to record</DropdownMenuSwitchItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Agent voice in voice mode</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={voice} onValueChange={setVoice}>
          {(["female", "male"] as const).map(id => (
            <DropdownMenuActionRow key={id} action={<DropdownMenuItemAction onSelect={() => setPlayed(id)}>{played === id ? "Played" : "Listen"}</DropdownMenuItemAction>}>
              <DropdownMenuRadioItem value={id}>{id === "female" ? "Natural · female" : "Natural · male"}</DropdownMenuRadioItem>
            </DropdownMenuActionRow>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem>More in Settings › Voice</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function PendingConfirmationExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [open, setOpen] = useState(false), [pending, setPending] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current) }, [])
  return <><Button variant="outline" onClick={() => setOpen(true)}>{t("studio.files.delete")}</Button>
    <ConfirmDialog open={open} onOpenChange={setOpen} title={t("studio.files.deleteTitle")} objectName="example.txt"
      confirmLabel={t("studio.files.delete")} pendingLabel={t("studio.files.deleting")} isPending={pending}
      onConfirm={() => { if (pending) return; setPending(true); timer.current = setTimeout(() => { timer.current = null; setPending(false); setOpen(false) }, 600) }} /></>
}

function DomainProgressExample() {
  const { t } = useCodevalancheStudioLocalization()
  return <ProgressBar value={0.36} label={t("studio.projects.configuration.usage")} size="sm"
    indicatorProps={{ "data-domain": "severity", style: { background: "var(--cv-warning)", opacity: 0.7 } }} />
}

function RadioCardsExample() {
  const {t}=useCodevalancheStudioLocalization()
  const [value,setValue]=useState("none")
  return <RadioCards ariaLabel={t("studio.visual.conversationBackground")} value={value} onValueChange={setValue} className="sm:grid-cols-2" options={[{value:"none",label:t("studio.visual.none")},{value:"inherit",label:t("studio.visual.inherit")}]}/>
}

function ChoiceListExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [value, setValue] = useState("none")
  return <ChoiceList label={t("studio.newTask.whereLabel")} footer={<Button variant="ghost" size="sm" className="w-full justify-start gap-2 px-2 font-normal">{t("studio.newTask.chooseWhere")}<ChevronDown aria-hidden className="size-[var(--cv-icon)]" /></Button>}>
    <ChoiceListItem selected={value === "none"} onSelect={() => setValue("none")} icon={<SquarePen />} label={t("studio.newTask.noFolder")} description={t("studio.newTask.noFolderDetail")} />
    <ChoiceListItem selected={value === "project"} onSelect={() => setValue("project")} icon={<Folder />} label="Creator" description={t("studio.newTask.inProject")} />
  </ChoiceList>
}

function ClosableTabsExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [items, setItems] = useState(["tasks", "projects"])
  const [value, setValue] = useState("tasks")
  return <Tabs ariaLabel={t("studio.remaining.terminalSessions")} value={value} onValueChange={setValue} options={items.map(id => ({value:id,label:t(id === "tasks" ? "studio.boards.conversations" : "studio.boards.projects"),trailingAction:<Button variant="ghost" size="icon-sm" aria-label={t("studio.core.close")} onClick={() => { const next=items.filter(item => item !== id);setItems(next);if(value === id)setValue(next[0] ?? "") }}><X /></Button>}))} />
}

export function CodevalancheUiGallery({ media, installerScreenshot }: { media?: VitrinaConversationMedia; installerScreenshot?: string }) {
  const { translator, t } = useCodevalancheStudioLocalization()
  const iconCopy = vitrinaIconCopy(translator.locale)
  const conversationCopy = vitrinaConversationCopy(translator.locale)
  const navigationCopy = vitrinaNavigationCopy(translator.locale)
  const content = useRef<HTMLDivElement>(null)
  const toolbar = useRef<HTMLElement>(null)
  const [speed, setSpeed] = useState<Speed>("normal")
  const [rtl, setRtl] = useState(false)
  const [reduced, setReduced] = useState(false)
  usePreviewDocument(speed, reduced, rtl)
  const [segment, setSegment] = useState<"list" | "board" | "calendar">("list")
  const [tab, setTab] = useState<"tasks" | "projects" | "missions">("tasks")
  const [filter, setFilter] = useState<"all" | "open" | "review" | "done">("all")
  const [voice, setVoice] = useState(true)
  const [progress, setProgress] = useState(0.35)
  const [tokens, setTokens] = useState(1284)
  const [context, setContext] = useState(68_000)
  const [revealKey, setRevealKey] = useState(0)
  const [thinking, setThinking] = useState(true)
  const [query, setQuery] = useState("")
  const [agree, setAgree] = useState(true)
  const [volume, setVolume] = useState(50)
  const [model, setModel] = useState("balanced")

  return (
    <TooltipProvider>
    <main className="min-h-dvh bg-[var(--cv-bg)] pt-[var(--vitrina-chrome-height,var(--cv-control-lg))] text-[var(--cv-fg)]">
      <header ref={toolbar} data-testid="vitrina-header" className="fixed inset-x-0 top-0 z-30 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-bg)]">
        <div className="mx-auto flex max-w-screen-2xl flex-wrap items-center justify-between gap-x-8 gap-y-2 px-4 py-3 md:px-6">
          <h1 className="text-platform-title font-semibold">Vitrina</h1>
          <div className="flex flex-wrap items-center gap-3">
            <CodevalancheVitrinaAppearanceControls />
            <SegmentedControl ariaLabel="Motion speed" value={speed} onValueChange={setSpeed} options={[{ value: "normal", label: "Normal speed" }, { value: "slow", label: "Slow ×4" }]} />
            <label className="flex items-center gap-2 text-platform-caption text-[var(--cv-fg-secondary)]"><Switch checked={reduced} onCheckedChange={setReduced} aria-label="Reduced motion" />Reduced motion</label>
            <label className="flex items-center gap-2 text-platform-caption text-[var(--cv-fg-secondary)]"><Switch checked={rtl} onCheckedChange={setRtl} aria-label="Right to left" />Right to left</label>
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-screen-2xl md:grid-cols-[14rem_minmax(0,1fr)] xl:grid-cols-[15rem_minmax(0,1fr)]">
        <CodevalancheVitrinaNavigation content={content} toolbar={toolbar} />
        <div ref={content} data-vitrina-content
          className="grid min-w-0 gap-8 px-4 pt-5 pb-[calc(var(--cv-control-lg)*2+env(safe-area-inset-bottom,0px))] md:px-6 md:pt-7 [&>section]:scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))]">
        <CodevalancheConversationGallery copy={conversationCopy} media={media} />
        <CodevalancheSidebarGallery />
        <CodevalancheComposerGallery />
        <CodevalancheWindowGallery imageUrl={media?.after} />
        <CodevalancheVitrinaWorkspacePanesGallery />
        <CodevalancheSettingsGallery />
        <CodevalancheVitrinaActivityGallery />
        <CodevalancheVitrinaHostLoadGallery />
        <CodevalancheVitrinaBoardGallery />
        <CodevalancheVitrinaOnboardingGallery />
        <CodevalancheVitrinaUpdatesGallery />
        <CodevalancheVitrinaInstallerInventory screenshot={installerScreenshot} />
        <CodevalancheAsciiGallery reducedMotion={reduced} speed={speed === "slow" ? .25 : 1} />
        <Section id="basics" title={navigationCopy.basics} note="The pieces every screen already uses. New screens start from these.">
          <Piece name="Buttons" file="button.tsx · Button" wide natural>
            <div className="flex flex-wrap items-center gap-2">
              <Button>Continue</Button>
              <Button variant="premium">Upgrade look</Button>
              <Button variant="outline">Outline</Button>
              <Button variant="secondary">Secondary</Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="subtle">Subtle</Button>
              <Button variant="ghost">Ghost</Button>
              <Button variant="link">Link</Button>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="destructive">Delete</Button>
              <Button variant="danger-ghost"><Trash2 aria-hidden="true" />Delete</Button>
            </div>
            <div className="flex items-center gap-2" data-vitrina-utility-buttons>
              <Button size="sm" variant="outline"><Plus aria-hidden="true" />New</Button>
              <SimpleTooltip label="Settings"><Button size="icon-sm" variant="ghost" aria-label="Settings"><Settings aria-hidden="true" /></Button></SimpleTooltip>
              <SimpleTooltip label="Edit"><Button size="icon-xs" variant="ghost" aria-label="Edit"><Pencil aria-hidden="true" /></Button></SimpleTooltip>
            </div>
          </Piece>
          <div className="col-span-12 min-w-0 lg:col-span-5">
          <Piece name="Fields" file="input.tsx (default, bare) · search-field.tsx · checkbox.tsx · range.tsx" natural>
            <div className="grid w-full gap-3">
              <Input placeholder="Project name" aria-label="Project name" />
              <SearchField value={query} onValueChange={setQuery} aria-label="Search" clearLabel="Clear search" placeholder="Search" />
              <BareFieldDemo value={query} onValueChange={setQuery} />
              <BareFieldDemo value="" onValueChange={setQuery} disabled />
              <label className="flex items-center gap-2 text-platform-label"><Checkbox checked={agree} onChange={event => setAgree(event.target.checked)} />Remember my choice</label>
              <label className="flex items-center gap-2 text-platform-label">
                {t("studio.message.player.volume")}
                <Range min={0} max={100} value={volume} onChange={event => setVolume(event.currentTarget.valueAsNumber)} />
              </label>
            </div>
          </Piece>
          </div>
          <div className="col-span-12 grid min-w-0 items-start gap-3 sm:grid-cols-2 lg:col-span-7">
          <Piece name="Select" file="select.tsx · Select" natural>
            <Select value={model} onValueChange={setModel}>
              <SelectTrigger aria-label="Model" className="w-full max-w-56"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="fast">Fast and light</SelectItem>
                <SelectItem value="balanced">Balanced</SelectItem>
                <SelectItem value="deep">Deep thinking</SelectItem>
              </SelectContent>
            </Select>
          </Piece>
          <Piece name="Menu with settings" file="dropdown-menu.tsx · Label · RadioItem · Sub · SwitchItem · ActionRow + ItemAction" natural>
            <SettingsMenuExample />
          </Piece>
          </div>
          <div className="col-span-12 grid min-w-0 items-start gap-3 md:grid-cols-2">
          <Piece name="Loading" file="skeleton.tsx · screen-states.tsx · BusyIndicator" natural>
            <div className="grid w-full gap-3">
              <SkeletonRegion label="Loading conversations"><SkeletonRow /><SkeletonRow lines={1} /></SkeletonRegion>
              <BusyIndicator size="sm" showLabel label="Saving" className="flex text-platform-caption text-[var(--cv-fg-muted)]" />
            </div>
          </Piece>
          <Piece name="Inside a panel" file="screen-states.tsx · EmptyState (panel, inline) · ErrorState · InlineError" natural>
            <div className="grid w-full gap-2">
              <EmptyState message="No files open yet." actionLabel="Open a file" onAction={() => undefined} />
              <EmptyState variant="inline" role="status" className="px-3 text-platform-caption text-[var(--cv-fg-muted)]" message="No matches." />
              <ErrorState message="Could not read the folder." retryLabel="Try again" onRetry={() => undefined} />
              <InlineError className="px-3">The address must start with https://.</InlineError>
            </div>
          </Piece>
          </div>
        </Section>

        <Section id="agents-at-work" title={navigationCopy.agents} note="The moments people watch most: tools running, a plan advancing, a request for permission, the context filling up.">
          <Piece name="Tool calls" file="agent-activity.tsx · ToolGroup, ToolRow" wide><ToolRunDemo /></Piece>
          <Piece name="Collapsible row" file="disclosure-chevron.tsx · DisclosureChevron · ui-library.css .cv-text-target"><DisclosureChevronDemo /></Piece>
          <Piece name="Plan" file="agent-activity.tsx · AgentPlan"><PlanDemo /></Piece>
          <Piece name="Plan card" file="agent-activity.tsx · PlanCard">
            <PlanCard title="The plan" progressLabel="2 of 4 done" steps={[
              { id: "1", label: "Fix the CSV export", status: "done", aside: <StatusPill tone="success">Export button</StatusPill> },
              { id: "2", label: "The page after payment", status: "done", aside: <StatusPill tone="success">Confirmation page</StatusPill> },
              { id: "3", label: "Card payment and Apple Pay", status: "current", aside: <StatusPill tone="info">Card payment</StatusPill> },
              { id: "4", label: "Translate into 18 languages", status: "pending", aside: <StatusPill tone="neutral">Translations</StatusPill> },
            ]} />
          </Piece>
          <Piece name="Approval" file="agent-activity.tsx · ApprovalCard"><ApprovalDemo /></Piece>
          <Piece name="Agent state" file="status.tsx · AgentStatusDot, AgentStatusIcon"><AgentStatesDemo /></Piece>
          <Piece name="Context window" file="agent-activity.tsx · ContextMeter">
            <ContextMeter used={context} total={200_000} label="Context used" caption="of 200,000 tokens" formatPercent={share => new Intl.NumberFormat("en", { style: "percent" }).format(share)} />
            <Button size="sm" variant="outline" onClick={() => setContext(value => (value >= 190_000 ? 22_000 : Math.min(200_000, value + 31_000)))}>More conversation</Button>
          </Piece>
          <Piece name="Thinking, then the answer" file="text-effects.tsx · TextShimmer, TextReveal">
            <div className="grid w-full gap-2 text-platform-body">
              {thinking ? <TextShimmer>Thinking…</TextShimmer> : <TextReveal key={revealKey} text="Settings now uses the shared colors in all four panels, and both themes look the same as before." />}
              <div><Button size="sm" variant="outline" onClick={() => { if (thinking) { setThinking(false); setRevealKey(value => value + 1) } else setThinking(true) }}>{thinking ? "Answer" : "Think again"}</Button></div>
            </div>
          </Piece>
        </Section>

        <Section id="voice-mode" title={navigationCopy.voice} note="The composer's send slot and the light behind it while voice mode runs. Colours come from the theme: your voice in the accent, the agent's in a second theme colour.">
          <Piece name="Start, Stop and the typing capsule" file="voice-live.tsx · VoiceStartButton · VoiceLiveControl" wide><VoiceLiveDemo /></Piece>
          <Piece name="Light behind the composer" file="voice-live.tsx · VoiceGlow · VoiceLevelBars" wide><VoiceGlowDemo /></Piece>
        </Section>

        <Section id="computer-use-presence" title="Computer Use on the desktop" note="While an agent holds the mouse: a light along every screen edge that takes no clicks and stays out of screenshots, and a pill at the top with Esc and Stop. Each sits in its own window over the desktop.">
          <Piece name="Screen edge light and Stop pill" file="computer-use-presence.tsx · ComputerUseScreenGlow · ComputerUseStopBar" wide>
            {/* The transform makes the fixed light frame this box instead of the page. */}
            <div className="relative flex h-40 items-start justify-center overflow-hidden rounded-[var(--cv-radius-panel)] bg-[var(--cv-surface)] pt-2" style={{ transform: "translateZ(0)" }}>
              <ComputerUseScreenGlow />
              <ComputerUseStopBar label="An agent is using your computer" escapeKey="Esc" stopLabel="Stop" onStop={() => undefined} />
            </div>
          </Piece>
        </Section>

        <Section id="confirmations" title={navigationCopy.confirm} note="Small destructive actions ask in place; heavy ones ask you to hold. Every confirmation happens where you clicked.">
          <Piece name="ConfirmDialog" file="confirm-dialog.tsx · ConfirmDialog"><PendingConfirmationExample /></Piece>
          <Piece name="Delete without a dialog" file="confirm-actions.tsx · ConfirmMorph">
            <ConfirmMorph label="Delete task" icon={<Trash2 />} question="Sure?" cancelLabel="No" confirmLabel="Delete" doneLabel="Deleted" undoLabel="Undo" onConfirm={() => new Promise(resolve => setTimeout(resolve, 400))} onUndo={() => undefined} />
          </Piece>
          <Piece name="Deleted, with Undo" file="toast.ts · showUndoToast">
            <Button variant="secondary" onClick={() => showUndoToast({ message: "Recipe deleted", undoLabel: "Undo", onUndo: () => showUndoToast({ message: "Recipe restored", undoLabel: "Undo", onUndo: () => undefined }) })}>
              <Trash2 aria-hidden />
              Delete a recipe
            </Button>
          </Piece>
          <Piece name="Hold for heavy actions" file="confirm-actions.tsx · HoldToConfirm">
            <HoldToConfirm label="Hold to delete the project" hint="Press and hold for one second to confirm." onConfirm={() => undefined} />
          </Piece>
          <Piece name="Copy" file="copy-button.tsx · CopyButton">
            <code className="rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] px-2 py-1 font-mono text-platform-caption">npm run typecheck</code>
            <CopyButton value="npm run typecheck" label="Copy command" copiedLabel="Copied" />
          </Piece>
          <Piece name="Icon tile" file="icon-tile.tsx · IconTile">
            <div className="grid w-full gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <IconTile tone="accent"><Folder /></IconTile>
                <IconTile tone="success"><Check /></IconTile>
                <IconTile tone="warning"><Warning /></IconTile>
                <IconTile tone="info"><Search /></IconTile>
                <IconTile tone="merge"><GitMerge /></IconTile>
                <IconTile tone="danger"><Trash2 /></IconTile>
                <IconTile tone="neutral"><Settings /></IconTile>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <IconTile size="sm" tone="accent"><Folder /></IconTile>
                <IconTile size="md" tone="accent"><Folder /></IconTile>
                <IconTile size="lg" tone="accent"><Folder /></IconTile>
                <span className="text-platform-caption text-[var(--cv-fg-muted)]">The tone names the kind of row, never a result.</span>
              </div>
            </div>
          </Piece>
          <Piece name="Shortcut" file="kbd.tsx · Kbd, KeyCombo">
            <span className="text-platform-label text-[var(--cv-fg-secondary)]">Search everything</span><KeyCombo keys={["Ctrl", "K"]} />
          </Piece>
        </Section>

        <Section id="selection" title={navigationCopy.choices} note="One highlight slides to the choice instead of jumping.">
          <Piece name="Segmented control" file="segmented-control.tsx (upgraded)">
            <SegmentedControl ariaLabel="View" value={segment} onValueChange={setSegment} phoneSize="roomy" options={[{ value: "list", label: "List" }, { value: "board", label: "Board" }, { value: "calendar", label: "Calendar" }]} />
          </Piece>
          <Piece name="RadioCards" file="radio-cards.tsx · RadioCards"><RadioCardsExample /></Piece>
          <Piece name="ChoiceList" file="choice-list.tsx · ChoiceList, ChoiceListItem"><ChoiceListExample /></Piece>
          <Piece name="Tabs" file="tabs.tsx · Tabs">
            <ClosableTabsExample />
            <Tabs ariaLabel="Sections" value={tab} onValueChange={setTab} className="w-full" options={[{ value: "tasks", label: "Tasks", count: 12 }, { value: "projects", label: "Projects", count: 4 }, { value: "missions", label: "Missions" }]} />
          </Piece>
          <Piece name="Side tabs" file="side-tabs.tsx · SideTabs">
            <SideTabsExample />
          </Piece>
          <Piece name="Filter chips" file="chip-group.tsx · ChipGroup">
            <ChipGroup ariaLabel="Filter" value={filter} onValueChange={setFilter} options={[{ value: "all", label: "All", count: 57 }, { value: "open", label: "Open", count: 12 }, { value: "review", label: "To review", count: 3 }, { value: "done", label: "Done", count: 42 }]} />
          </Piece>
          <Piece name="Breadcrumb" file="breadcrumb.tsx · Breadcrumb">
            <BreadcrumbExample />
          </Piece>
          <Piece name="Switch" file="switch.tsx (spring)">
            <label className="flex items-center gap-2 text-platform-label"><Switch checked={voice} onCheckedChange={setVoice} aria-label="Voice replies" />Voice replies</label>
          </Piece>
        </Section>

        <Section id="status-and-messages" title={navigationCopy.status}>
          <Piece name="Anchored popover" file="anchored-popover.tsx · AnchoredPopover, PropertyList">
            <AnchoredPopoverExample />
          </Piece>
          <Piece name="Emoji reactions" file="reactions.tsx · ReactionPicker, ReactionChips">
            <ReactionsExample />
          </Piece>
          <Piece name="Line across a chat" file="labeled-divider.tsx · LabeledDivider">
            <div className="grid w-full gap-4">
              <LabeledDivider label="Context handoff" />
              <LabeledDivider label="New" tone="accent" shape="wavy" />
            </div>
          </Piece>
          <Piece name="While you were away" file="digest-card.tsx · DigestCard, DigestCardRow">
            <DigestCard icon={<Moon />} title="While you were away" aside="since 23:10">
              <DigestCardRow tone="success" icon={<Check />}>Finished and verified: 2</DigestCardRow>
              <DigestCardRow tone="warning" icon={<StatusPending />}>Waiting for you: 3 (below)</DigestCardRow>
              <DigestCardRow icon={<RotateCcw />}>Restarted because they went quiet: 1</DigestCardRow>
            </DigestCard>
          </Piece>
          <Piece name="From box and task card" file="from-box.tsx · FromBox">
            <div className="grid w-full gap-3">
              <FromBox variant="hero" lines={3} icon={<Compass />} from="Task from the Coordinator · Shop" showAllLabel="Show all" showLessLabel="Show less">
                Build card payments on the checkout page with Stripe in test mode. Do not touch the confirmation page; another agent does it. When you finish, run the payment tests.
              </FromBox>
              <FromBox icon={<Compass />} from="From Coordinator" time="21:20" showAllLabel="Show all" showLessLabel="Show less">When the payment succeeds, send the event "payment_ok". The confirmation page waits for exactly this name.</FromBox>
            </div>
          </Piece>
          <Piece name="Event line" file="event-line.tsx · EventLine">
            <div className="grid w-full">
              <EventLine icon={<Check />} tone="success" time="21:12"><b className={CHAT_META_NAME_CLASS}>Export button</b> finished and I checked it</EventLine>
              <EventLine icon={<RotateCcw />} time="21:24"><b className={CHAT_META_NAME_CLASS}>Translations</b> was silent, I restarted it once</EventLine>
              <EventLine icon={<ErrorNotice />} tone="danger" time="21:40" action={<Button variant="outline" size="xs">Try again</Button>}>Could not send the message to <b className={CHAT_META_NAME_CLASS}>Card payment</b></EventLine>
              <EventLine icon={<GitMerge />} tone="merge" time="21:41">Merged agent/export into main</EventLine>
              <EventLine icon={<Send />} time="21:42" showAllLabel="Show all" showLessLabel="Show less"
                quote="Build card payments on the checkout page with Stripe in test mode. Do not touch the confirmation page; another agent does it. When you finish, run the payment tests.">To <b className={CHAT_META_NAME_CLASS}>Card payment</b></EventLine>
            </div>
          </Piece>
          <Piece name="Event group (folded lines)" file="event-group.tsx · EventGroup">
            <div className="grid w-full gap-[var(--cv-space-2)]">
              <EventGroup icon={<MessageSquare />} time="21:44" summary="3 agents reported: Card payment, Export button, Translations">
                <EventLine icon={<MessageSquare />} time="21:40"><b className={CHAT_META_NAME_CLASS}>Card payment</b>: payments work in test mode</EventLine>
                <EventLine icon={<MessageSquare />} time="21:42" showAllLabel="Show all" showLessLabel="Show less"
                  quote="The CSV export streams rows now, so 50,000 rows no longer freeze the page. The tests pass: 18 of 18.">
                  <b className={CHAT_META_NAME_CLASS}>Export button</b>:</EventLine>
                <EventLine icon={<MessageSquare />} time="21:44"><b className={CHAT_META_NAME_CLASS}>Translations</b>: 4 languages added</EventLine>
              </EventGroup>
              <EventGroup icon={<MessageSquare />} time="21:50" defaultOpen summary="Card payment reported">
                <EventLine icon={<MessageSquare />} time="21:50"><b className={CHAT_META_NAME_CLASS}>Card payment</b>: done</EventLine>
              </EventGroup>
            </div>
          </Piece>
          <Piece name="The conversation's one card" file="chat-card.tsx · ChatCard, ChatCardChip" wide>
            <div className="grid w-full max-w-[680px] gap-[var(--cv-chat-gap-block)]">
              <ChatCard icon={<Compass />} title="From Coordinator" meta="21:20">When the payment succeeds, send the event "payment_ok". The confirmation page waits for exactly this name.</ChatCard>
              <ChatCard title="Steps from the Coordinator" meta="2 of 4 done" footer={<><ChatCardChip icon={<Folder />}>card-payment</ChatCardChip><Button variant="outline" size="xs" className="ms-auto">View changes</Button></>}>A card has one header (icon, title, a note at the end), its words, then a footer for facts and actions.</ChatCard>
              <ChatCard tone="attention" icon={<GitMerge />} title="Branch agent/header conflicts with main"
                footer={<><Button size="sm">Let the coordinator</Button><Button size="sm" variant="outline">I'll do it</Button></>}>Conflicting files: app/layout.tsx. Nothing was merged; who resolves it?</ChatCard>
              <ChatCard tone="danger" icon={<ErrorNotice />} title="The agent could not start" footer={<Button size="sm" variant="outline">Try again</Button>}>Its messages are kept and will be delivered when it starts.</ChatCard>
            </div>
          </Piece>
          <Piece name="Show more" file="show-more.tsx · ShowMore">
            <GalleryShowMore />
          </Piece>
          <Piece name="Conversation text" file="lib/ui/conversation-styles.ts">
            <div className="grid w-full gap-[var(--cv-chat-gap-row)]">
              <p className={CHAT_TITLE_CLASS}>A name: a card's title</p>
              <p className={CHAT_TEXT_CLASS}>What someone says: an answer, your own words, the words in a card.</p>
              <p className={CHAT_META_CLASS}>What the app notes: a time, a duration, a count, an event line.</p>
              <div className="flex flex-wrap items-center gap-2 pt-2"><Button size="sm">Decision</Button><Button size="sm" variant="outline">Other choice</Button><Button size="xs" variant="outline">Small action</Button><Button size="xs" variant="ghost">Quiet action</Button></div>
            </div>
          </Piece>
          <Piece name="Status pills" file="status.tsx · StatusPill">
            <StatusPill tone="accent" dot>Running</StatusPill>
            <StatusPill tone="warning" dot>Needs review</StatusPill>
            <StatusPill tone="success" dot>Done</StatusPill>
            <StatusPill tone="danger" dot>Failed</StatusPill>
            <StatusPill tone="neutral">Draft</StatusPill>
          </Piece>
          <Piece name="Banners" file="banner.tsx · Banner" wide>
            <div className="grid w-full gap-2">
              <Banner tone="info" title="A new version is ready">It installs the next time you open Codevalanche.</Banner>
              <Banner tone="warning" title="Claude reached its limit" action={<Button size="sm" variant="outline">Continue with another AI</Button>}>It resets at 21:40.</Banner>
              <Banner tone="danger" title="You are offline" onDismiss={() => undefined} dismissLabel="Dismiss">Agents keep working; results arrive when you reconnect.</Banner>
              <Banner tone="warning" actionPlacement="end" action={<Button size="sm" variant="secondary">Try again</Button>}>Settings cannot be saved yet: Codevalanche is still connecting to this PC.</Banner>
              <Banner tone="neutral" actionPlacement="end" action={<Button size="sm" variant="outline">Start the Coordinator</Button>}>The Coordinator is off, so this agent stopped too. Nothing was deleted.</Banner>
            </div>
          </Piece>
          <Piece name="Empty state" file="blank-slate.tsx · BlankSlate">
            <BlankSlate icon={<Inbox />} title="No tasks waiting for you" description="When an agent needs an answer or a review, it appears here." action={<Button size="sm">New task</Button>} />
          </Piece>
        </Section>

        <Section id="numbers-and-progress" title={navigationCopy.progress}>
          <SegmentedProgressDemo />
          <Piece name="Progress" file="progress.tsx · ProgressBar">
            <div className="grid w-full gap-3">
              <ProgressBar value={progress} label="Upload" />
              <ProgressBar value={null} label="Preparing" size="sm" />
              <DomainProgressExample />
              <div><Button size="sm" variant="outline" onClick={() => setProgress(value => (value >= 1 ? 0.1 : Math.min(1, value + 0.22)))}>Advance</Button></div>
            </div>
          </Piece>
          <StepProgressDemo />
          <Piece name="Ring" file="progress.tsx · ProgressRing">
            <ProgressRing value={progress} label="Quota used" tone={progress > 0.8 ? "warning" : "accent"} />
          </Piece>
          <Piece name="Measured rows" file="metric-list.tsx · MetricList · MetricRow" wide>
            <MetricList label="Processes" columns={["Process", "CPU", "Memory", "Running for"]} actionLabel="Actions">
              <MetricRow title="codex" detail="Fix the login form · Agent" metrics={["12.4 %", "182 MB", "4 min"]} action={<Button size="sm" variant="outline">Stop</Button>} />
              <MetricRow depth={1} title="node" detail="Fix the login form" metrics={["0.3 %", "64 MB", "3 min"]} action={<Button size="sm" variant="outline">Stop</Button>} />
              <MetricRow title="llama-server" detail="Local model" metrics={["Measuring…", "5.1 GB", "1 h"]} action={<Button size="sm" variant="ghost">End</Button>} />
              <MetricRow title="Codevalanche" detail="App" metrics={["1.2 %", "240 MB", "2 h"]} />
            </MetricList>
          </Piece>
          <Piece name="Rolling number" file="animated-number.tsx · AnimatedNumber">
            <div className="grid gap-2">
              <AnimatedNumber value={tokens} locale="en" className="text-platform-title-lg font-semibold" />
              <span className="text-platform-caption text-[var(--cv-fg-muted)]">words written today</span>
              <div><Button size="sm" variant="outline" onClick={() => setTokens(value => (value > 9_000 ? 1_284 : value + 37 + Math.round(Math.random() * 480)))}>Write more</Button></div>
            </div>
          </Piece>
        </Section>

        <Section id="cards" title={navigationCopy.cards}>
          <Piece name="Decision and recovery" file="decision-surface.tsx · DecisionSurface · DecisionButton">
            <div className="grid w-full gap-3">
              <DecisionSurface tone="waiting" align="center"><span className={DECISION_SURFACE_BODY_CLASS}>Waiting for your decision</span>
                <div className={`flex flex-wrap gap-2 ${DECISION_SURFACE_ACTIONS_CLASS}`}><DecisionButton>{t("studio.runCard.approval.allowOnce")}</DecisionButton><DecisionButton variant="outline">{t("studio.runCard.approval.deny")}</DecisionButton></div>
              </DecisionSurface>
              <DecisionSurface tone="success">Confirmed</DecisionSurface>
              <DecisionSurface tone="danger" stacked><span>Recovery needed</span><div><DecisionButton>{t("studio.core.tryAgain")}</DecisionButton></div></DecisionSurface>
              {/* In a narrow column (the left bar's DECISIONS) the actions go under the text by themselves. */}
              <div className="w-72"><DecisionSurface tone="waiting" align="center"><span className={DECISION_SURFACE_BODY_CLASS}>Waiting for your decision</span>
                <div className={DECISION_SURFACE_ACTIONS_CLASS}><DecisionButton variant="outline">Review</DecisionButton></div>
              </DecisionSurface></div>
            </div>
          </Piece>
          <Piece name="Interactive" file="card.tsx · CardButton">
            <CardButton className="w-full max-w-72">
              <span className="flex items-center gap-2"><FolderOpen aria-hidden="true" className="size-[var(--cv-icon)] text-[var(--cv-fg-muted)]" /><CardTitle as="span">codevalanche.com</CardTitle></span>
              <CardDescription as="span" className="mt-1">3 agents working · 2 min ago</CardDescription>
            </CardButton>
          </Piece>
          <Piece name="Surface and inset" file="card.tsx · Card">
            <Card className="w-full"><CardTitle>Surface</CardTitle><CardDescription>A quiet container.</CardDescription>
              <Card variant="inset" padding="sm" className="mt-3"><CardDescription>Inset, inside another surface.</CardDescription></Card>
            </Card>
          </Piece>
        </Section>
        <CodevalancheIconGallery {...iconCopy} copy={{ ...iconCopy.copy, close: t("studio.core.close") }} locale={translator.formattingLocale} />
        <CodevalancheVitrinaColors />
        <CodevalancheVitrinaNativeControls />
        <CodevalancheCoverageGallery />
        </div>
      </div>
    </main>
    </TooltipProvider>
  )
}

function SideTabsExample() {
  const [value, setValue] = useState<"general" | "coordinator" | "folders" | "usage">("general")
  return <div className="grid w-full max-w-md overflow-hidden rounded-[var(--cv-radius-surface)] border border-[var(--cv-border-subtle)] sm:grid-cols-[calc(var(--cv-u)*180)_minmax(0,1fr)]">
    <SideTabs ariaLabel="Project settings" title="Project settings" value={value} onValueChange={setValue} options={[
      { value: "general", label: "General", icon: <Settings /> }, { value: "coordinator", label: "Coordinator", icon: <Inbox /> },
      { value: "folders", label: "Folders", icon: <Folder /> }, { value: "usage", label: "Usage", icon: <Search /> }]} />
    <div className="p-4 text-platform-caption text-[var(--cv-fg-muted)]">{value}</div>
  </div>
}
