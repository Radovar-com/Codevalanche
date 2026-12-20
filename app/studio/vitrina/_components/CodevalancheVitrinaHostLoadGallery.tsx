"use client"

import { useEffect, useMemo, useState, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { Card, CardTitle } from "@/components/ui/card"
import { LoadingState } from "@/components/ui/screen-states"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { CODEVALANCHE_UI_LOCALE_TAGS, getCodevalancheLocaleDefinition, type CodevalancheUiLocaleTag } from "@/lib/localization/codevalancheLocaleCatalog"
import { loadCodevalancheLocaleBundle } from "@/lib/localization/codevalancheLocaleBundleRegistry"
import { createCodevalancheTranslator } from "@/lib/localization/codevalancheLocaleMessages"

import { CodevalancheStudioMachineLoadMeters } from "../../_components/CodevalancheStudioActivityMachineLoadSection"
import { CodevalancheStudioActivityLabeledSection } from "../../_components/CodevalancheStudioActivitySectionFrame"
import { CodevalancheStudioHostPressureNoticeView, type CodevalancheHostPressureStopState } from "../../_components/CodevalancheStudioSidebarHostPressureNotice"
import {
  buildCodevalancheHostPressureNoticeView,
  buildCodevalancheMachineLoadView,
  type CodevalancheHostLoadTranslate,
  type CodevalancheHostPressureHideChoice,
} from "../../_components/codevalancheHostLoadModel"
import type { CodevalancheHostLoadLevel, CodevalancheHostLoadSnapshot } from "../../_components/codevalancheHostLoadSource"

const GB = 1024 ** 3
const LONG_TITLE = "Refactor the whole checkout flow, keep every translation and check the installer on a clean Windows machine"

function sample(input: {
  overall: CodevalancheHostLoadLevel
  memory?: CodevalancheHostLoadLevel
  cpu?: CodevalancheHostLoadLevel
  disk?: CodevalancheHostLoadLevel
  io?: CodevalancheHostLoadLevel
  cpuPercent: number
  availableGb: number
  drives: { mount: string; freeGb: number; totalGb: number; used?: boolean; level: CodevalancheHostLoadLevel }[]
  long?: boolean
}): CodevalancheHostLoadSnapshot {
  const signal = (level: CodevalancheHostLoadLevel = "none") => ({ level, since: level === "none" ? null : 1 })
  return {
    v: 1,
    sampledAt: 1,
    hostName: "VITRINA-PC",
    pressure: { overall: input.overall, memory: signal(input.memory), cpu: signal(input.cpu), disk: signal(input.disk), io: signal(input.io) },
    cpu: { usedPercent: input.cpuPercent },
    memory: { availableBytes: input.availableGb * GB, totalBytes: 32 * GB, commitPercent: null },
    drives: input.drives.map(drive => ({ mount: drive.mount, freeBytes: drive.freeGb * GB, totalBytes: drive.totalGb * GB, usedByCodevalanche: drive.used === true, level: drive.level })),
    heaviest: [
      { conversationId: "c1", runId: "r1", kind: "agent", label: input.long ? LONG_TITLE : "Fix the login page", cpuPercent: 41, memoryBytes: 2.1 * GB },
      { conversationId: "c2", runId: "r2", kind: "localModel", label: "Qwen 3 · local model", cpuPercent: 33, memoryBytes: 9.4 * GB },
      { conversationId: null, runId: null, kind: "other", label: "Background indexing", cpuPercent: 12, memoryBytes: 0.6 * GB },
    ],
  }
}

const CALM = sample({ overall: "none", cpuPercent: 18, availableGb: 21.4, drives: [{ mount: "C:", freeGb: 412, totalGb: 953, level: "none" }, { mount: "E:", freeGb: 1210, totalGb: 1863, used: true, level: "none" }] })
const ELEVATED = sample({ overall: "elevated", memory: "elevated", cpuPercent: 64, availableGb: 2.4, drives: [{ mount: "C:", freeGb: 61, totalGb: 953, level: "none" }, { mount: "E:", freeGb: 14, totalGb: 1863, used: true, level: "elevated" }], disk: "elevated" })
const SEVERE = sample({ overall: "severe", memory: "severe", cpu: "elevated", io: "elevated", cpuPercent: 97, availableGb: 0.4, drives: [{ mount: "C:", freeGb: 3.1, totalGb: 953, level: "severe" }, { mount: "E:", freeGb: 9, totalGb: 1863, used: true, level: "elevated" }], disk: "severe", long: true })

const LANGUAGE_NAMES: Partial<Record<CodevalancheUiLocaleTag, string>> = { en: "English", ro: "Română", ar: "العربية", de: "Deutsch", ja: "日本語" }

function Example({ name, file, children }: { name: string; file: string; children: ReactNode }) {
  const id = `example-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")}`
  return (
    <Card id={id} data-vitrina-example={file} padding="none" className="scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))]">
      <div className="flex items-baseline justify-between gap-3 border-b border-[var(--cv-border-subtle)] px-4 py-2">
        <CardTitle data-vitrina-example-title className="shrink-0 whitespace-nowrap text-platform-label">{name}</CardTitle>
        <code title={file} className="min-w-0 truncate font-mono text-platform-caption text-[var(--cv-fg-muted)]">{file}</code>
      </div>
      <div className="flex min-w-0 flex-wrap items-start gap-3 p-4">{children}</div>
    </Card>
  )
}

/**
 * This PC's load (18 Dec 2026): the sidebar notice and the Activity panel's
 * Machine load card, in every state and in any of the 17 languages, at the
 * sidebar's width and narrower. The language and direction here are local to
 * this section, so one page shows Arabic right to left beside the app's own.
 */
export function CodevalancheVitrinaHostLoadGallery() {
  const [locale, setLocale] = useState<CodevalancheUiLocaleTag>("en")
  const [width, setWidth] = useState<"sidebar" | "narrow">("sidebar")
  const [hidden, setHidden] = useState<CodevalancheHostPressureHideChoice | null>(null)
  // Only the app's own language is loaded up front; the others are fetched the first time they are chosen.
  const [loaded, setLoaded] = useState<CodevalancheUiLocaleTag | null>(null)
  useEffect(() => {
    let current = true
    void loadCodevalancheLocaleBundle(locale).then(() => { if (current) setLoaded(locale) })
    return () => { current = false }
  }, [locale])
  const translator = useMemo(() => createCodevalancheTranslator(loaded ?? locale), [loaded, locale])
  const t = useMemo<CodevalancheHostLoadTranslate>(() => (key, values) => translator.t(key, values), [translator])
  const dir = getCodevalancheLocaleDefinition(locale).direction
  const frame = width === "sidebar" ? "w-[15rem]" : "w-[11.5rem]"
  const panel = width === "sidebar" ? "w-[20rem]" : "w-[14rem]"
  const notice = (snapshot: CodevalancheHostLoadSnapshot, stops?: Record<string, CodevalancheHostPressureStopState>) => {
    const view = buildCodevalancheHostPressureNoticeView(snapshot, t, translator.formattingLocale)
    return view
      ? <CodevalancheStudioHostPressureNoticeView view={view} t={t} stops={stops} onForceStop={() => {}} onHide={() => {}} />
      : <p className="text-platform-caption text-[var(--cv-fg-muted)]">Pressure none: nothing is drawn.</p>
  }
  const card = (snapshot: CodevalancheHostLoadSnapshot | null) => (
    <CodevalancheStudioActivityLabeledSection label={translator.t("settings.activityInbox.modules.machine_load.label")}>
      {snapshot
        ? <CodevalancheStudioMachineLoadMeters meters={buildCodevalancheMachineLoadView(snapshot, t, translator.formattingLocale)} t={t} />
        : <LoadingState label={t("studio.hostLoad.card.loading")} rows={3} />}
    </CodevalancheStudioActivityLabeledSection>
  )
  const elevatedView = buildCodevalancheHostPressureNoticeView(ELEVATED, t, translator.formattingLocale)
  return (
    <section id="host-load" aria-labelledby="host-load-title" className="grid gap-3">
      <div className="grid gap-1">
        <h2 id="host-load-title" className="text-platform-title-sm font-semibold text-[var(--cv-fg)]">This PC&apos;s load</h2>
        <p className="max-w-prose text-platform-caption text-[var(--cv-fg-muted)]">The sidebar notice when the PC works too hard (with Force stop and Hide), and the Machine load card of the Activity panel. Words come from the chosen language; Arabic draws right to left.</p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Select value={locale} onValueChange={value => setLocale(value as CodevalancheUiLocaleTag)}>
          <SelectTrigger size="sm" aria-label="Language of this section" data-testid="vitrina-host-load-language" className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            {CODEVALANCHE_UI_LOCALE_TAGS.map(tag => <SelectItem key={tag} value={tag}>{LANGUAGE_NAMES[tag] ?? tag}</SelectItem>)}
          </SelectContent>
        </Select>
        <SegmentedControl ariaLabel="Width" value={width} onValueChange={setWidth} options={[{ value: "sidebar", label: "Sidebar width" }, { value: "narrow", label: "Narrow" }]} />
      </div>
      <div dir={dir} lang={locale} data-testid="vitrina-host-load" data-locale-ready={loaded === locale ? "true" : "false"} className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr))]">
        <Example name="PC load notice: elevated" file="host-load.tsx · PressureNotice">
          <div className={frame}>{notice(ELEVATED)}</div>
        </Example>
        <Example name="PC load notice: severe, long names" file="host-load.tsx · PressureNotice">
          <div className={frame}>{notice(SEVERE, { r2: "stopping" })}</div>
        </Example>
        <Example name="PC load notice: a Stop that failed" file="host-load.tsx · PressureNotice">
          <div className={frame}>{notice(SEVERE, { r1: "failed" })}</div>
        </Example>
        <Example name="PC load notice: none and hidden" file="CodevalancheStudioSidebarHostPressureNotice.tsx">
          <div className={`grid gap-2 ${frame}`}>
            {notice(CALM)}
            {hidden || !elevatedView
              ? <div className="grid gap-2">
                <p className="text-platform-caption text-[var(--cv-fg-muted)]">Hidden ({hidden}): nothing is drawn.</p>
                <div><Button size="xs" variant="outline" onClick={() => setHidden(null)}>Show again</Button></div>
              </div>
              : <CodevalancheStudioHostPressureNoticeView view={elevatedView} t={t} onForceStop={() => {}} onHide={setHidden} />}
          </div>
        </Example>
        <Example name="Machine load: calm" file="host-load.tsx · LoadMeter">
          <div className={panel}>{card(CALM)}</div>
        </Example>
        <Example name="Machine load: elevated" file="host-load.tsx · LoadMeter">
          <div className={panel}>{card(ELEVATED)}</div>
        </Example>
        <Example name="Machine load: severe" file="host-load.tsx · LoadMeter">
          <div className={panel}>{card(SEVERE)}</div>
        </Example>
        <Example name="Machine load: first reading" file="CodevalancheStudioActivityMachineLoadSection.tsx">
          <div className={panel}>{card(null)}</div>
        </Example>
      </div>
    </section>
  )
}
