"use client"

import { useMemo } from "react"

import { LoadMeter } from "@/components/ui/host-load"
import { Cpu, Gauge, HardDrive } from "@/components/ui/icons"
import { LoadingState } from "@/components/ui/screen-states"
import { StatusPill } from "@/components/ui/status"
import { getCodevalancheActivityInboxModuleCopy } from "@/lib/ui/activity-inbox-copy"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

import { CodevalancheStudioActivityLabeledSection } from "./CodevalancheStudioActivitySectionFrame"
import {
  buildCodevalancheMachineLoadView,
  type CodevalancheHostLoadTranslate,
  type CodevalancheMachineLoadMeterView,
} from "./codevalancheHostLoadModel"
import { useCodevalancheHostLoad } from "./codevalancheHostLoadSource"

/** The meters as drawn, from finished views: Vitrina shows them in any language through this. */
export function CodevalancheStudioMachineLoadMeters(input: {
  meters: readonly CodevalancheMachineLoadMeterView[]
  t: CodevalancheHostLoadTranslate
}) {
  return (
    <div data-testid="activity-machine-load" className="grid min-w-0">
      {input.meters.map(meter => (
        <LoadMeter
          key={meter.id}
          icon={meter.id === "cpu" ? <Cpu /> : meter.id === "memory" ? <Gauge /> : <HardDrive />}
          label={meter.label}
          value={meter.value}
          fraction={meter.fraction}
          level={meter.level}
          levelLabel={meter.levelLabel}
          title={meter.usedByCodevalanche ? input.t("studio.hostLoad.card.driveBadgeHint") : undefined}
          badge={meter.usedByCodevalanche
            ? <StatusPill tone="accent" dot={false} data-testid="activity-machine-load-codevalanche-drive">{input.t("studio.hostLoad.card.driveBadge")}</StatusPill>
            : undefined}
        />
      ))}
    </div>
  )
}

/**
 * "Machine load" in the Activity panel: this PC's processor, memory left and
 * free space per drive. It watches the PC only while the panel is open with
 * the module shown, and lets go the moment either stops being true. Outside
 * the desktop shell there is nothing to measure and the section is absent.
 */
export function CodevalancheStudioActivityMachineLoadSection(input: {
  open: boolean
  visible: boolean
}) {
  const { translator } = useCodevalancheStudioLocalization()
  const { available, snapshot } = useCodevalancheHostLoad(input.open && input.visible)
  const translate = useMemo<CodevalancheHostLoadTranslate>(() => (key, values) => translator.t(key, values), [translator])
  const meters = useMemo(
    () => snapshot ? buildCodevalancheMachineLoadView(snapshot, translate, translator.formattingLocale) : null,
    [snapshot, translate, translator.formattingLocale],
  )
  if (!available || !input.visible || !input.open) return null
  return (
    <CodevalancheStudioActivityLabeledSection label={getCodevalancheActivityInboxModuleCopy("machine_load").label}>
      {meters
        ? <CodevalancheStudioMachineLoadMeters meters={meters} t={translate} />
        : <LoadingState label={translate("studio.hostLoad.card.loading")} rows={3} testId="activity-machine-load-loading" />}
    </CodevalancheStudioActivityLabeledSection>
  )
}
