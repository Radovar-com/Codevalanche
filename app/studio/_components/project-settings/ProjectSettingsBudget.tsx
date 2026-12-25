"use client"

import { useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import type { ProjectsUsageBudget, ProjectsUsagePlanPercent, ProjectsUsagePlanWindow } from "../../../../lib/projects/codevalancheProjectsView.ts"
import { classifyProviderRateLimitWindow } from "../../settings/_components/anthropicUsageCardModel.ts"
import { usageOfLimitPercent } from "./codevalancheStudioProjectSettingsWindowModel.ts"
import { requestCodevalancheStudioProjectsAction } from "../codevalancheStudioProjectsSettingsModel.ts"

type Kind = ProjectsUsageBudget["kind"]
const K = "studio.projectSettings.window."
// The AI a plan window belongs to, by its product name (the engine reads plan windows only for these two).
const CONNECTION_NAMES: Readonly<Record<string, string>> = { "anthropic-cli": "Claude", codex: "Codex" }

/**
 * C-I1 (15 Nov): a plan window as "Your AIs" names it, with its AI and what is used now:
 * "Claude · Weekly limit · 62% used now"; an old reading says no "now". Codex's "primary"/"secondary" are slots, never a name: with no
 * length reported they read "Plan limit". No raw id is shown.
 */
export function codevalancheStudioBudgetWindowLabel(window: ProjectsUsagePlanWindow & { stale?: boolean }, t: (key: string, values?: Record<string, string | number>) => string): string {
  return [budgetWindowName(window, t), t(window.stale ? `${K}budgetWindowUsed` : `${K}budgetWindowUsedNow`, { used: usageOfLimitPercent(window.usedPercent / 100) })].join(" · ")
}

function budgetWindowName(window: Pick<ProjectsUsagePlanWindow, "connection" | "window" | "windowMinutes">, t: (key: string) => string): string {
  const kind = classifyProviderRateLimitWindow(window.window, typeof window.windowMinutes === "number" ? window.windowMinutes : null)
  const name = kind.kind === "fiveHour" ? t(`${K}budgetWindowFiveHour`)
    : kind.kind === "weekly" || kind.kind === "weeklyAllModels" ? t(`${K}budgetWindowWeekly`)
    : kind.kind === "weeklyModel" ? `${t(`${K}budgetWindowWeekly`)} · ${kind.model}` : t(`${K}budgetWindow`)
  return [CONNECTION_NAMES[window.connection], name].filter(Boolean).join(" · ")
}

/** What one budget reads as: "50K of 200K tokens (25%)" or "40% of 80% of the plan". */
function codevalancheStudioBudgetUsedText(budget: Pick<ProjectsUsageBudget, "kind" | "limit" | "used">,
  t: (key: string, values?: Record<string, string | number>) => string, locale?: string): string | null {
  if (budget.used === null) return null
  if (budget.kind === "planPercent") return t(`${K}budgetUsedPlan`, { used: usageOfLimitPercent(budget.used / 100), limit: Math.round(budget.limit) })
  const compact = (() => { try { return new Intl.NumberFormat(locale || undefined, { notation: "compact", maximumFractionDigits: 1 }) } catch { return new Intl.NumberFormat() } })()
  return t(`${K}budgetUsedTokens`, { used: compact.format(budget.used), limit: compact.format(budget.limit), percent: `${usageOfLimitPercent(budget.limit > 0 ? budget.used / budget.limit : 0)}%` })
}

/**
 * n10 I2 (Maintainer's table, row 12): the owner's budget for this project, in tokens or in % of the plan.
 * It only announces (80%, 100%) and never stops or pauses anything. The % kind is absent, not disabled,
 * when the plan's percent cannot be read, and a line says why; a budget already in % stays as it was saved.
 * Only the owner sets it, here.
 */
export function ProjectSettingsBudget(input: { workspaceId: string; budget: ProjectsUsageBudget | null; plan: ProjectsUsagePlanPercent | undefined; onChanged(): void }) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const say = t as unknown as (key: string, values?: Record<string, string | number>) => string
  const plan = input.plan?.available ? input.plan : null
  const windows = useMemo(() => (plan?.windows ?? []).filter(window => typeof window?.id === "string" && window.id && Number.isFinite(window.usedPercent)), [plan])
  const canPercent = windows.length > 0
  // The saved window, when the plan has no reading for it now: the budget keeps it until the owner chooses another.
  const saved = input.budget?.kind === "planPercent" ? input.budget.window ?? null : null
  const unread = saved !== null && !windows.some(window => window.id === saved)
  // Null until the owner chooses, so readings that come or go under the open form change nothing.
  const [chosenKind, setKind] = useState<Kind | null>(null), [chosenWindow, setPlanWindow] = useState<string | null>(null)
  const kind = chosenKind ?? input.budget?.kind ?? "tokens"
  const planWindow = chosenWindow ?? saved ?? windows[0]?.id ?? ""
  const [limit, setLimit] = useState(input.budget ? String(input.budget.limit) : "")
  const [error, setError] = useState<"invalid" | "failed" | null>(null), [busy, setBusy] = useState(false)

  async function send(budget: Record<string, unknown> | null) {
    if (busy) return
    setBusy(true); setError(null)
    try { await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "set_budget", budget }); input.onChanged() }
    catch { setError("failed") } finally { setBusy(false) }
  }
  function save() {
    const value = Number(limit.trim())
    if (!Number.isInteger(value) || value <= 0 || (kind === "planPercent" && value > 100)) { setError("invalid"); return }
    void send(kind === "planPercent" ? { kind, limit: value, window: planWindow } : { kind, limit: value })
  }
  const used = input.budget ? codevalancheStudioBudgetUsedText(input.budget, say, translator.formattingLocale) : null
  const since = input.budget ? (() => { try { return new Intl.DateTimeFormat(translator.formattingLocale || undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(input.budget!.since)) } catch { return null } })() : null

  return <section data-testid="project-budget" className="space-y-3">
    <div className="min-w-0">
      <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.budgetTitle")}</div>
      <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.budgetHint")}</div>
    </div>
    {input.budget ? <p data-testid="project-budget-used" className="tabular-nums text-[var(--cv-fg)]">
      {used}{since ? <span className="text-[var(--cv-fg-secondary)]"> · {t("studio.projectSettings.window.budgetSince", { when: since })}</span> : null}</p> : null}
    {input.budget?.estimatedRuns ? <p data-testid="project-budget-estimated" className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.coordinator.usage.estimated", { count: input.budget.estimatedRuns })}</p> : null}
    {canPercent || kind === "planPercent" || saved ? <SegmentedControl<Kind> role="radiogroup" ariaLabel={t("studio.projectSettings.window.budgetKind")} value={kind}
      onValueChange={value => { setKind(value); setError(null) }}
      options={[{ value: "tokens", label: t("studio.projectSettings.window.budgetKindTokens") }, { value: "planPercent", label: t("studio.projectSettings.window.budgetKindPlan") }]} /> : null}
    {unread ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS} data-testid="project-budget-plan-kept">{t("studio.projectSettings.window.budgetPlanKept")}</p>
      : canPercent ? null : <p className={SETTINGS_ROW_DESCRIPTION_CLASS} data-testid="project-budget-plan-unavailable">
        {t(input.plan && !input.plan.available && input.plan.reason === "no_reading" ? "studio.projectSettings.window.budgetPlanNoReading" : "studio.projectSettings.window.budgetPlanUnavailable")}</p>}
    {kind === "planPercent" ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.budgetPlanAccount")}</p> : null}
    <div className="flex flex-wrap items-center gap-2">
      <Input data-testid="project-budget-limit" inputMode="numeric" className="w-[calc(var(--cv-u)*144)] tabular-nums" value={limit}
        aria-label={kind === "planPercent" ? t("studio.projectSettings.window.budgetLimitPercent") : t("studio.projectSettings.window.budgetLimitTokens")}
        placeholder={kind === "planPercent" ? "80" : "1000000"} aria-invalid={error === "invalid" || undefined}
        onChange={event => { setLimit(event.target.value); if (error === "invalid") setError(null) }}
        onKeyDown={event => { if (event.key === "Enter") save() }} />
      <span className="text-[var(--cv-fg-secondary)]">{kind === "planPercent" ? "%" : t("studio.projectSettings.window.budgetTokensUnit")}</span>
      {kind === "planPercent" ? <Select value={planWindow} onValueChange={setPlanWindow}>
        <SelectTrigger data-testid="project-budget-window" className="w-auto min-w-[calc(var(--cv-u)*160)]" aria-label={t("studio.projectSettings.window.budgetWindow")}><SelectValue /></SelectTrigger>
        <SelectContent>{unread ? <SelectItem value={saved}>{budgetWindowName({ connection: saved.split("/")[0], window: saved.slice(saved.indexOf("/") + 1) }, say)}</SelectItem> : null}{windows.map(window => <SelectItem key={window.id} value={window.id}>{codevalancheStudioBudgetWindowLabel(window, say)}</SelectItem>)}</SelectContent>
      </Select> : null}
      <Button type="button" size="sm" data-testid="project-budget-save" aria-busy={busy || undefined} onClick={save}>{t("studio.projectSettings.window.budgetSave")}</Button>
      {input.budget ? <Button type="button" size="sm" variant="ghost" data-testid="project-budget-remove" aria-busy={busy || undefined}
        onClick={() => void send(null)}>{t("studio.projectSettings.window.budgetRemove")}</Button> : null}
    </div>
    {error ? <p role="alert" data-testid="project-budget-error" className="text-platform-caption text-[var(--cv-danger)]">
      {t(error === "failed" ? "studio.projectSettings.window.budgetFailed" : kind === "planPercent" ? "studio.projectSettings.window.budgetInvalidPercent" : "studio.projectSettings.window.budgetInvalidTokens")}</p> : null}
  </section>
}
