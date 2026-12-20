"use client"

/**
 * The ONE presentation for subscription usage and additional accounts, shared
 * by every subscription provider (Claude, Codex, and any future one).
 *
 * Two cards used to carry their own copies of these blocks, and they drifted:
 * one provider showed plan + windows + accounts, the other a different subset
 * with different wording. The owner's requirement is blunt — identical
 * structure everywhere: who is connected, what plan, which limit windows
 * remain, and the same additional-accounts section. Any provider-specific
 * text arrives through props; the structure itself is not configurable.
 */

import { StatusPill } from "@/components/ui/status"
import { useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"

import type { ProviderRateLimitWindowRow } from "@/app/studio/settings/_components/anthropicUsageCardModel"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";

/**
 * Q85 (lot D · D2): the plan line printed "Planpro" -- the label and the value
 * the account reports were two text nodes with nothing between them. One
 * translated sentence with a `{plan}` slot carries both, so each language puts
 * its own separator in ("Plan: Pro"). The value stays the account's own; only
 * a bare lowercase word ("pro", "plus", "max") gets its first letter raised,
 * the way the provider's own apps print it. Anything else is shown as it came.
 */
export function formatCodevalancheProviderPlanTier(planTier: string): string {
  const value = planTier.trim()
  return /^[a-z]+$/u.test(value) ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : value
}

export function ProviderRateLimitWindowList(input: {
  windows: readonly ProviderRateLimitWindowRow[]
  testId?: string
  rowTextClass?: string
}) {
  if (input.windows.length === 0) return null
  return (
    <div className="mt-2 space-y-2" {...(input.testId ? { "data-testid": input.testId } : {})}>
      {input.windows.map((window, index) => (
        <div key={`${window.label}-${index}`} className={input.rowTextClass ?? "text-platform-caption"}>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="min-w-0 break-words capitalize text-[var(--cv-fg)]">{window.label}</span>
            <span className="min-w-0 break-words" style={{ color: "var(--cv-fg-muted)" }}>
              {/* The age belongs on the same line as the number it qualifies.
                  Split across two lines a reader takes the percentage as now
                  and the age as decoration, which is the reading that shipped. */}
              {[window.percentText, window.measuredText, window.resetText]
                .filter(Boolean)
                .join(" · ") || settingsT("settings.providers.noReading")}
            </span>
          </div>
          {window.percentValue !== null ? (
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-cv-pill bg-[var(--cv-surface-raised)]">
              <div
                className="cv-progress-fill h-full rounded-cv-pill"
                style={{
                  width: `${window.percentValue}%`,
                  // A reading nothing has refreshed is drawn in the neutral ink
                  // rather than in success green: the colour is the fastest
                  // thing the eye reads, and green says "headroom, now".
                  background: window.isStale
                    ? "var(--cv-fg-muted)"
                    : window.tone === "danger"
                      ? "var(--cv-danger)"
                      : window.tone === "warning" ? "var(--cv-warning)" : "var(--cv-success)",
                }}
              />
            </div>
          ) : null}
        </div>
      ))}
    </div>
  )
}

type ProviderPeerConnectionAction = {
  id: string
  label: string
  disabled?: boolean
  /**
   * When set, the action asks first, in the row, and this is what it asks: what
   * the action costs (a sign-out that needs the browser to sign back in).
   */
  confirmNote?: string
}

/** One model this connection offers, and whether it currently shows in the picker. */
type ProviderPeerConnectionModelOption = {
  id: string
  label: string
  visible: boolean
}

export type ProviderPeerConnectionPresentationRow = {
  profileId: string
  alias: string
  identityNode?: ReactNode
  method: "subscription" | "api_key"
  connected: boolean
  disconnectedLabel?: string
  disconnectedTone?: "warning" | "muted"
  planTier: string | null
  /** A plain "limit reached · resets …" line the provider itself reported. */
  limitNotice?: string | null
  /** APP-17: an "approaching limit" line the provider reported without a percentage. */
  warningNotice?: string | null
  windows: readonly ProviderRateLimitWindowRow[]
  /** APP-17: one quiet line under the windows (e.g. local token totals). */
  usageNote?: string | null
  runtime: string | null
  actions: readonly ProviderPeerConnectionAction[]
  actionContent?: ReactNode
  /**
   * Every concrete model this connection offers (defect 10, owner 2026-09-03):
   * shown only while `connected`, with one checkbox per model that toggles
   * whether the model selector shows it. Absent or empty renders nothing —
   * a disconnected row, an account-mode peer with no static catalog, and a
   * connection this feature does not yet cover all look identical: no list.
   */
  modelVisibility?: readonly ProviderPeerConnectionModelOption[]
  onModelVisibilityToggle?: (modelId: string, visible: boolean) => void
}

export function ProviderPeerConnectionList(input: {
  providerKey: string
  connections: readonly ProviderPeerConnectionPresentationRow[]
  busy: boolean
  canAdd: boolean
  showAdd?: boolean
  onAdd: () => void
  onAction: (profileId: string, actionId: string) => void
  /**
   * Audit UI-07 (26 Sep): the answer to the last account action (Refresh, Add,
   * Remove): "Signed in as …" or why it failed. Before, the cards set it into a
   * state value they never rendered, so Refresh looked like it did nothing.
   */
  message?: string | null
}) {
  // Audit UI-07: Remove on an additional account deletes its profile and its
  // saved sign-in, so it asks first, in the row, before anything happens.
  // #210: so does an action that carries a `confirmNote` (Disconnect signs the
  // CLI out, and signing back in needs the browser again).
  const [confirming, setConfirming] = useState<{ profileId: string; actionId: string } | null>(null)
  const act = (profileId: string, actionId: string) => {
    const action = input.connections.find((connection) => connection.profileId === profileId)?.actions.find((candidate) => candidate.id === actionId)
    if ((actionId === "remove" && profileId !== "default") || action?.confirmNote) {
      setConfirming({ profileId, actionId })
      return
    }
    input.onAction(profileId, actionId)
  }
  return (
    <div className="border-t border-[color-mix(in_srgb,var(--cv-border-subtle)_60%,transparent)] px-4 py-3" data-testid={`${input.providerKey}-peer-connections`}>
      <ul className="space-y-2">
        {input.connections.map((connection) => (
          <li
            key={connection.profileId}
            data-provider-peer={connection.profileId}
            data-testid={`${input.providerKey}-peer-${connection.profileId}`}
            // A subscription row is where a ring's Details lands, so it can hold
            // focus (by script only: it is not a Tab stop).
            tabIndex={connection.method === "subscription" ? -1 : undefined}
            className="grid gap-2 rounded-cv-panel border border-[var(--cv-border-subtle)] px-3 py-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--cv-focus-ring)]"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {connection.identityNode ?? (
                <span className="min-w-0 truncate text-platform-caption font-medium text-[var(--cv-fg)]">{connection.alias}</span>
              )}
              <StatusPill className="font-normal">
                {connection.method === "subscription" ? settingsT("settings.providers.subscription") : settingsT("settings.providers.apiKeyMethod")}
              </StatusPill>
              <StatusPill dot tone={connection.connected ? "success" : connection.disconnectedTone === "muted" ? "neutral" : "warning"}>
                {connection.connected ? settingsT("settings.providers.connected") : connection.disconnectedLabel ?? settingsT("settings.navigation.notConnected")}
              </StatusPill>
            </div>
            <div className="grid gap-1" data-provider-peer-slot="plan-usage">
              {connection.planTier ? (
                <span className="text-platform-caption text-[var(--cv-fg-muted)]" data-provider-peer-plan="">
                  {settingsT("settings.common.planValue", { plan: formatCodevalancheProviderPlanTier(connection.planTier) })}
                </span>
              ) : null}
              {connection.limitNotice ? (
                <span role="status" className="text-platform-caption text-[var(--cv-danger)]" data-provider-peer-limit-notice="">
                  {connection.limitNotice}
                </span>
              ) : null}
              {connection.warningNotice ? (
                <span role="status" className="text-platform-caption text-[color-mix(in_srgb,var(--cv-warning)_65%,var(--cv-fg))]" data-provider-peer-warning-notice="">
                  {connection.warningNotice}
                </span>
              ) : null}
              <ProviderRateLimitWindowList windows={connection.windows} rowTextClass="text-platform-caption" />
              {connection.usageNote ? (
                <span className="text-platform-caption text-[var(--cv-fg-muted)]" data-provider-peer-usage-note="">
                  {connection.usageNote}
                </span>
              ) : null}
            </div>
            <div className="min-h-0 text-platform-caption text-[var(--cv-fg-muted)]" data-provider-peer-slot="runtime-source">
              {connection.runtime}
            </div>
            {connection.connected && connection.modelVisibility && connection.modelVisibility.length > 0 ? (
              <div className="grid gap-1 pt-0" data-provider-peer-slot="model-visibility">
                <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                  {settingsT("settings.providers.modelsFromThisConnection")}
                </span>
                <ul className="grid gap-1">
                  {connection.modelVisibility.map((model) => {
                    const inputId = `${input.providerKey}-${connection.profileId}-model-${model.id}`
                    return (
                      <li key={model.id} className="flex min-w-0 items-center gap-2">
                        <Checkbox
                          id={inputId}
                          checked={model.visible}
                          disabled={!connection.onModelVisibilityToggle}
                          aria-disabled={input.busy || undefined}
                          onChange={(event) => (
                            !input.busy && connection.onModelVisibilityToggle?.(model.id, event.target.checked)
                          )}
                        />
                        <label
                          htmlFor={inputId}
                          className="min-w-0 truncate text-platform-caption text-[var(--cv-fg-secondary)]"
                        >
                          {model.label}
                        </label>
                        <span className="sr-only">
                          {model.visible
                            ? settingsT("settings.providers.modelShownInSelector", { model: model.label })
                            : settingsT("settings.providers.modelHiddenFromSelector", { model: model.label })}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2" data-provider-peer-slot="actions">
              {connection.actionContent}
              {connection.actions.map((action) => (
                <Button variant="unstyled" size="unstyled"
                  key={action.id}
                  type="button"
                  aria-label={`${action.label} ${connection.alias}`}
                  disabled={input.busy || action.disabled === true}
                  onClick={() => act(connection.profileId, action.id)}
                  className="max-w-full shrink whitespace-normal [overflow-wrap:anywhere] rounded-cv-control border border-[var(--cv-border-subtle)] px-2 py-0 text-platform-caption text-[var(--cv-fg-secondary)] ui-hover-surface disabled:opacity-50"
                >
                  {action.label}
                </Button>
              ))}
            </div>
            {/* A connection that changed under the question (the action is gone) drops it. */}
            {confirming?.profileId === connection.profileId
              && (confirming.actionId === "remove" || connection.actions.some((action) => action.id === confirming.actionId)) ? (
              <div className="cv-surface-enter flex flex-wrap items-center justify-end gap-2" role="group" data-testid={`${input.providerKey}-peer-confirm-${connection.profileId}`}>
                <span className="text-platform-caption text-[var(--cv-fg-secondary)]">
                  {confirming.actionId === "remove"
                    ? settingsT("settings.providers.confirmRemoveAccount", { account: connection.alias })
                    : connection.actions.find((action) => action.id === confirming.actionId)?.confirmNote}
                </span>
                <Button variant="unstyled" size="unstyled"
                  type="button"
                  disabled={input.busy}
                  onClick={() => setConfirming(null)}
                  className="min-h-6 max-w-full shrink whitespace-normal [overflow-wrap:anywhere] rounded-cv-control border border-[var(--cv-border-subtle)] px-2 py-0 text-platform-caption text-[var(--cv-fg-secondary)] ui-hover-surface disabled:opacity-50"
                >
                  {settingsT("common.cancel")}
                </Button>
                <Button variant="unstyled" size="unstyled"
                  type="button"
                  disabled={input.busy}
                  onClick={() => { setConfirming(null); input.onAction(connection.profileId, confirming.actionId) }}
                  className="min-h-6 max-w-full shrink whitespace-normal [overflow-wrap:anywhere] rounded-cv-control border border-[var(--cv-danger)] px-2 py-0 text-platform-caption text-[var(--cv-danger)] ui-hover-destructive disabled:opacity-50"
                >
                  {confirming.actionId === "remove"
                    ? settingsT("common.remove")
                    : connection.actions.find((action) => action.id === confirming.actionId)?.label}
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {input.message ? (
        <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]" role="status">
          {input.message}
        </p>
      ) : null}
      {input.showAdd === false ? null : <div className="mt-2 flex justify-end">
        <Button variant="unstyled" size="unstyled"
          type="button"
          disabled={input.busy || !input.canAdd}
          data-testid={`${input.providerKey}-add-connection`}
          onClick={input.onAdd}
          className="max-w-full shrink whitespace-normal [overflow-wrap:anywhere] rounded-cv-control border border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)] ui-hover-surface disabled:opacity-50"
        >
          {settingsT("settings.providers.addConnection")}</Button>
      </div>}
    </div>
  )
}
