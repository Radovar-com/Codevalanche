"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { RefreshCw, Shield, Info } from "@/components/ui/icons"
import { SimpleTooltip } from "@/components/ui/tooltip"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS as labels } from "@/lib/desktop/plugins/index.ts"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { formatCodevalancheStudioDateTime, translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type {
  CodevalancheDesktopPluginsRegistryEntryView as Entry,
  CodevalancheDesktopPluginsRow as Row,
  CodevalancheDesktopPluginsSnapshot as Snapshot,
} from "./codevalancheDesktopPluginsSectionModel.ts"

const providers = ["codex", "claude-code"] as const
const unknownStatus = () => studioT("studio.quota.unconfirmed")

export type ToolReceipt = { toolCount: number; tools: string[]; checkedAt: number }

function validToolNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((name): name is string =>
    typeof name === "string" && /^[a-zA-Z0-9._-]{1,128}$/u.test(name)).slice(0, 1024) : []
}

// The native verifier returns a non-empty, unique list. A count alone is not evidence.
export function readToolReceipt(payload: { toolCount?: unknown; tools?: unknown }): ToolReceipt | null {
  const tools = validToolNames(payload.tools)
  if (!Array.isArray(payload.tools) || !tools.length || payload.tools.length !== tools.length ||
    payload.toolCount !== tools.length || new Set(tools).size !== tools.length) return null
  return { tools, toolCount: tools.length, checkedAt: Date.now() }
}

export function checkTime(at?: number) {
  return at && at > 0 && Number.isFinite(new Date(at).getTime()) ? formatCodevalancheStudioDateTime(at) : null
}

export function ToolDirectory({ tools }: { tools?: string[] }) {
  const [query, setQuery] = useState("")
  const names = validToolNames(tools)
  if (!names.length) return null
  const filtered = names.filter(name => name.toLowerCase().includes(query.trim().toLowerCase()))
  return <div className="grid min-w-0 gap-2">
    <Input type="search" value={query} data-testid="tool-filter" autoComplete="off"
      onChange={event => setQuery(event.target.value)} aria-label={t("settings.plugins.details.tools")}
      placeholder={t("settings.plugins.details.tools")}/>
    <div className="flex max-h-40 flex-wrap gap-1 overflow-y-auto" data-testid="verified-tools">
      {filtered.length ? filtered.map(name => <code key={name}
        className="max-w-full break-all rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-xs text-[var(--cv-fg-secondary)]">{name}</code>)
        : <span className="text-xs text-[var(--cv-fg-muted)]">{t("settings.plugins.details.tools")} · 0</span>}
    </div>
  </div>
}

export function StartupIssue({ entry }: { entry: Entry }) {
  const affected = providers.filter(provider => entry.launchProblems?.[provider])
  return <span className="mt-0.5 flex flex-wrap items-center gap-x-1 text-platform-caption text-[var(--cv-warning)]"
    data-testid={`codevalanche-plugin-not-working-${entry.id}`}>
    <Info className="size-[var(--cv-icon)]" aria-hidden="true" />
    {t("settings.plugins.proof.startupIssue")}
    {affected.length ? <span>· {affected.map(provider => labels[provider]).join(", ")}</span> : null}
  </span>
}

function StartupHistory({ entry, onRefresh }: { entry: Entry; onRefresh?: () => void }) {
  // Native signals are process-wide by allocated name. A refusal may have no timestamp.
  const signals = providers.filter(provider => entry.launchSignals?.[provider] || entry.launchProblems?.[provider])
  return <div className="relative space-y-1 pe-10" data-testid="plugin-last-start">
    <dt className="text-[var(--cv-fg-secondary)]">
      {studioT("studio.mcp.last")}
      {onRefresh ? <SimpleTooltip label={t("common.refresh")}>
        <Button type="button" size="icon-sm" variant="ghost" className="absolute end-0 top-0"
          aria-label={t("common.refresh")} onClick={onRefresh}>
          <RefreshCw className="size-[var(--cv-icon)]" aria-hidden="true" />
        </Button>
      </SimpleTooltip> : null}
    </dt>
    {signals.length ? signals.map(provider => {
      const signal = entry.launchSignals?.[provider]
      const time = checkTime(signal?.at)
      const issue = signal?.issue ?? entry.launchProblems?.[provider]
      const status = issue === "needs_sign_in" ? t("settings.plugins.connector.status.needsSignIn")
        : issue === "failed" ? t("settings.plugins.proof.startupIssue")
        : time && signal?.issue === null ? studioT("studio.projects.resources.availability.ready") : unknownStatus()
      return <dd key={provider}>{[labels[provider], status, time].filter(Boolean).join(" · ")}</dd>
    }) : <dd>{entry.startupProblem === "needs_sign_in" ? t("settings.plugins.connector.status.needsSignIn")
      : entry.startupProblem ? t("settings.plugins.proof.startupIssue") : unknownStatus()}</dd>}
  </div>
}

type Result = ToolReceipt | "needs_sign_in" | "busy" | "error"

export function McpEvidence(input: {
  entry: Entry
  row: Row
  workspaceId: string | null
  workspaceName?: string | null
  launch?: Snapshot["launch"]
  onRefresh?: () => void
  loadError?: string | null
  onVerifyLocal?: (signal: AbortSignal) => Promise<ToolReceipt | null>
  onVerify?: (id: string) => Promise<ToolReceipt | "needs_sign_in" | null>
  busy: boolean
  account: string | null
  connect: ReactNode
}) {
  const { entry, row, launch, onVerify, onRefresh } = input
  const connector = row.connector
  const [check, setCheck] = useState<{ row: Row; result: Result } | null>(null)
  // Never reuse a receipt across registry snapshots, even for an identical row id.
  const result = check?.row === row && !input.busy && !input.loadError ? check.result : null
  const signedIn = connector?.state === "connected" && result !== "needs_sign_in"
  const planned = providers.filter(provider => {
    const plan = provider === "codex" ? launch?.codex : launch?.claudeCode
    return entry.harnesses.includes(provider) && plan?.enabledEntryIds?.includes(entry.id)
      && !plan.harnessManagedEntryIds?.includes(entry.id)
  })
  const scoped = !entry.projectPath || entry.projectInScope === true
  const planLabel = entry.projectInScope === false ? t("settings.plugins.proof.outside")
    : !entry.effectiveEnabled ? t("settings.plugins.state.off")
    : scoped && planned.length ? planned.map(provider => labels[provider]).join(", ") : unknownStatus()
  const local = !connector && input.workspaceId && entry.localCheck && scoped && entry.effectiveEnabled
    && planned.length ? input.onVerifyLocal : undefined
  const pending = useRef<AbortController | null>(null)
  useEffect(() => {
    setCheck(null)
    return () => { pending.current?.abort() }
  }, [row, input.workspaceId, input.busy, input.loadError, launch])
  const verify = async () => {
    if (!local && !(connector && onVerify)) return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setCheck({ row, result: "busy" })
    // The native check has a six-second budget. Also bound a stalled WebView reply.
    const timer = local ? setTimeout(() => {
      controller.abort()
      setCheck({ row, result: "error" })
    }, 7500) : undefined
    const clear = () => clearTimeout(timer)
    controller.signal.addEventListener("abort", clear, { once: true })
    try {
      const receipt = local ? await local(controller.signal) : await onVerify!(connector!.connectorId)
      if (!controller.signal.aborted) setCheck({ row, result: receipt ?? "error" })
    } catch {
      if (!controller.signal.aborted) setCheck({ row, result: "error" })
    } finally {
      clear()
      if (pending.current === controller) pending.current = null
    }
  }
  return <div className="space-y-4 border-t border-[var(--cv-border-subtle)] pt-4 text-xs">
    {connector ? <div className="space-y-1" data-testid="codevalanche-plugin-details-connector">
      <p data-testid="codevalanche-plugin-details-connector-status">
        {t("settings.general.account.title")} · {result === "needs_sign_in" ? t("settings.plugins.connector.status.needsSignIn") : input.account}
      </p>
      {signedIn ? <p className="text-[var(--cv-fg-secondary)]">{t("settings.plugins.connector.connectedNote")}</p> : input.connect}
    </div> : null}
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">{t("settings.plugins.proof.availability")}</p>
        {(!result || result === "error" || result === "needs_sign_in") ?
          <span className="inline-flex items-center gap-1.5 text-[var(--cv-fg-secondary)]">
            <span className="size-1.5 rounded-full bg-[var(--cv-fg-muted)]" aria-hidden="true" />
            {unknownStatus()}
          </span> : null}
      </div>
      {result === "busy" ? <p role="status">{t("settings.plugins.loading")}</p>
        : result && typeof result === "object" ? <>
          <p role="status" data-testid="connector-tools">{t("settings.plugins.proof.received")} · {result.toolCount} · {checkTime(result.checkedAt)}</p>
          <ToolDirectory tools={result.tools}/>
        </> : null}
      {local ? <>
        <code className="block break-all text-[var(--cv-fg-secondary)]"><bdi>{entry.localCheck}</bdi></code>
        <p className="flex items-start gap-2 text-[var(--cv-fg-secondary)]">
          <Shield className="mt-0.5 size-[var(--cv-icon)] shrink-0" aria-hidden="true" />
          {t("settings.plugins.proof.listOnly")}
        </p>
      </> : null}
      {local && result === "busy" ? <Button type="button" size="sm" variant="outline" data-testid="cancel-local-mcp"
        onClick={() => { pending.current?.abort(); setCheck(null) }}>{t("common.cancel")}</Button> : null}
      {result === "error" ? <p role="alert" className="text-[var(--cv-danger)]">{t(local ? "settings.plugins.proof.localFailed" : "settings.plugins.access.failed")}</p> : null}
      {(local || (signedIn && onVerify)) && !input.busy && !input.loadError && result !== "busy" ?
        <Button type="button" size="sm" className="h-auto max-w-full whitespace-normal py-1.5" data-testid={local ? "verify-local-mcp" : "verify-connector"} onClick={verify}>
          {t(local ? "settings.plugins.proof.testLocal" : "settings.aiConnections.verify")}
        </Button> : null}
      {!local && scoped && entry.effectiveEnabled && (!connector || (signedIn && !onVerify)) && row.catalog?.connect?.state !== "token" ?
        <p className="text-[var(--cv-fg-secondary)]">{t("settings.plugins.proof.manual")}</p> : null}
    </div>
    <dl className="space-y-4 border-t border-[var(--cv-border-subtle)] pt-4">
      <div data-testid="plugin-launch-plan" className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-sm">
        <dt className="font-semibold [overflow-wrap:anywhere]">{t("settings.plugins.proof.plan")}
          {input.workspaceId ? <> · <bdi>{input.workspaceName || t("settings.plugins.details.inThisWorkspace")}</bdi></> : null}
        </dt>
        <dd className="font-medium">{planLabel}</dd>
        <dd className="basis-full text-xs text-[var(--cv-fg-secondary)]">{t("settings.plugins.proof.usage")}</dd>
      </div>
      <StartupHistory entry={entry} onRefresh={onRefresh && !input.busy && result !== "busy" ? () => {
        setCheck(null)
        onRefresh()
      } : undefined}/>
    </dl>
    {input.loadError ? <p role="alert" className="text-[var(--cv-danger)]">{input.loadError}</p> : null}
  </div>
}
