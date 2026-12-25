"use client"

import { useCallback, useEffect, useMemo, useState } from "react"

import { Button } from "@/components/ui/button"
import { PressureNotice } from "@/components/ui/host-load"
import { Spinner } from "@/components/ui/spinner"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

import {
  buildCodevalancheHostPressureNoticeView,
  hideCodevalancheHostPressure,
  readCodevalancheHostPressureHidden,
  resolveCodevalancheHostPressureHidden,
  writeCodevalancheHostPressureHidden,
  type CodevalancheHostLoadStopTarget,
  type CodevalancheHostLoadTranslate,
  type CodevalancheHostPressureHideChoice,
  type CodevalancheHostPressureNoticeView,
} from "./codevalancheHostLoadModel"
import { useCodevalancheHostLoad } from "./codevalancheHostLoadSource"
import type { CodevalancheHostLoadForceStop } from "./codevalancheHostLoadForceStop"

export type CodevalancheHostPressureStopState = "stopping" | "unconfirmed" | "failed"

const HIDE_CHOICES: readonly CodevalancheHostPressureHideChoice[] = ["untilClear", "hour", "tomorrow"]
const HIDE_KEYS = {
  untilClear: "studio.hostLoad.notice.hideUntilClear",
  hour: "studio.hostLoad.notice.hideHour",
  tomorrow: "studio.hostLoad.notice.hideTomorrow",
} as const

/** The notice as drawn, from a finished view: Vitrina shows it in any language through this. */
export function CodevalancheStudioHostPressureNoticeView(input: {
  view: CodevalancheHostPressureNoticeView
  t: CodevalancheHostLoadTranslate
  unconfirmedMessage?: string
  stops?: Readonly<Record<string, CodevalancheHostPressureStopState>>
  onForceStop?: (runId: string) => void
  onHide?: (choice: CodevalancheHostPressureHideChoice) => void
  className?: string
}) {
  const { view, t } = input
  return (
    <PressureNotice
      data-testid="codevalanche-sidebar-host-pressure"
      level={view.level}
      title={view.title}
      details={view.details}
      itemsLabel={view.items.length > 0 ? t("studio.hostLoad.notice.heaviest") : undefined}
      items={view.items.map(item => {
        const stop = item.runId ? input.stops?.[item.runId] : undefined
        return {
          id: item.id,
          label: item.label,
          detail: item.detail,
          note: stop === "unconfirmed" ? input.unconfirmedMessage : stop === "failed" ? t("studio.hostLoad.notice.stopFailed") : undefined,
          action: !item.runId || !input.onForceStop ? undefined
            : stop === "stopping" ? (
              <span role="status" className="inline-flex items-center gap-1 text-platform-caption text-[var(--cv-fg-muted)]">
                <Spinner size="sm" />{t("studio.hostLoad.notice.stopping")}
              </span>
            ) : (
              <Button
                size="xs"
                variant="outline"
                data-testid="codevalanche-host-pressure-force-stop"
                aria-label={t("studio.hostLoad.notice.forceStopNamed", { name: item.label })}
                onClick={() => input.onForceStop?.(item.runId!)}
              >
                {t("studio.hostLoad.notice.forceStop")}
              </Button>
            ),
        }
      })}
      hide={input.onHide ? {
        label: t("studio.hostLoad.notice.hide"),
        heading: t("studio.hostLoad.notice.hide"),
        options: HIDE_CHOICES.map(choice => ({ value: choice, label: t(HIDE_KEYS[choice]) })),
        onSelect: value => input.onHide?.(value as CodevalancheHostPressureHideChoice),
      } : undefined}
      className={input.className}
    />
  )
}

function readStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/**
 * The sidebar's one notice that this PC is working too hard. Nothing is drawn
 * while the pressure is none, outside the desktop shell, or while the person
 * hid it. It watches the PC only while the window is visible, and not at all
 * while a timed "hide" lasts ("until it clears" keeps watching: it has to see
 * the pressure clear).
 */
export function CodevalancheStudioSidebarHostPressureNotice(input: {
  forceStop?: CodevalancheHostLoadForceStop
  /** Which run Stop ends for a heavy entry; see `CodevalancheHostLoadStopTarget`. */
  stopTarget?: CodevalancheHostLoadStopTarget
  storage?: Pick<Storage, "getItem" | "setItem"> | null
}) {
  const { translator } = useCodevalancheStudioLocalization()
  const storage = input.storage === undefined ? readStorage() : input.storage
  const [hostName, setHostName] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const hidden = hostName === null ? null : readCodevalancheHostPressureHidden(storage, hostName)
  const timedHideUntil = hidden?.mode === "until" && hidden.until > Date.now() ? hidden.until : null
  const { snapshot } = useCodevalancheHostLoad(timedHideUntil === null)
  const [stops, setStops] = useState<Record<string, CodevalancheHostPressureStopState>>({})
  void revision

  // A timed hide wakes the notice at its end.
  useEffect(() => {
    if (timedHideUntil === null) return
    const timer = window.setTimeout(() => setRevision(value => value + 1), Math.max(0, timedHideUntil - Date.now()) + 50)
    return () => window.clearTimeout(timer)
  }, [timedHideUntil])

  useEffect(() => {
    if (snapshot && snapshot.hostName !== hostName) setHostName(snapshot.hostName)
  }, [snapshot, hostName])

  const resolved = resolveCodevalancheHostPressureHidden(hidden, snapshot?.pressure.overall ?? null, Date.now())
  useEffect(() => {
    if (hostName !== null && hidden && !resolved.keep) {
      writeCodevalancheHostPressureHidden(storage, hostName, null)
      setRevision(value => value + 1)
    }
  }, [hostName, hidden, resolved.keep, storage])

  // A run that left the list is no longer being stopped.
  useEffect(() => {
    if (!snapshot) return
    const present = new Set(snapshot.heaviest.map(run => run.runId).filter(Boolean))
    setStops(current => {
      const kept = Object.fromEntries(Object.entries(current).filter(([runId]) => present.has(runId)))
      return Object.keys(kept).length === Object.keys(current).length ? current : kept
    })
  }, [snapshot])

  const translate = useMemo<CodevalancheHostLoadTranslate>(() => (key, values) => translator.t(key, values), [translator])
  const view = useMemo(
    () => buildCodevalancheHostPressureNoticeView(snapshot, translate, translator.formattingLocale, input.stopTarget),
    [snapshot, translate, translator.formattingLocale, input.stopTarget],
  )

  const forceStop = input.forceStop
  const onForceStop = useCallback((runId: string) => {
    if (!forceStop) return
    setStops(current => ({ ...current, [runId]: "stopping" }))
    void forceStop(runId).catch(() => "failed" as const).then(outcome => {
      setStops(current => outcome === "failed" || outcome === "unconfirmed" ? { ...current, [runId]: outcome } : current)
    })
  }, [forceStop])

  const onHide = useCallback((choice: CodevalancheHostPressureHideChoice) => {
    if (!hostName) return
    writeCodevalancheHostPressureHidden(storage, hostName, hideCodevalancheHostPressure(choice, Date.now()))
    setRevision(value => value + 1)
  }, [hostName, storage])

  if (!view || resolved.hidden) return null
  return (
    <CodevalancheStudioHostPressureNoticeView
      view={view}
      t={translate}
      stops={stops}
      unconfirmedMessage={translator.t("studio.core.agentBackgroundWorkStoppedUnconfirmed")}
      onForceStop={forceStop ? onForceStop : undefined}
      onHide={onHide}
      className="mx-1 mb-1"
    />
  )
}
