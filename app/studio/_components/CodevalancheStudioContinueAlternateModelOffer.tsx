"use client"

import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { useCodevalancheLocalization } from "../../../lib/localization/codevalancheLocalizationRuntime.ts"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { alternateModelCopy } from "../../../lib/localization/codevalancheAlternateModelMessages.ts"
import { QUOTA_PAUSE_STATUS, QUOTA_RESUME_MESSAGES } from "../../../lib/localization/codevalancheQuotaResumeMessages.ts"
import type { QuotaPause } from "../../../lib/agent/codevalancheQuotaPause.ts"
import type { CodevalancheConfiguredConnectionInventory } from "../../../lib/ai/codevalancheConfiguredConnections.ts"
import { resolveCodevalancheStudioFriendlyAccountLabel } from "./codevalancheStudioAccountPresentation.ts"
import { resolveCodevalancheAlternateModel } from "./codevalancheStudioContinueAlternateModel.ts"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"
import type { AlternateModelOffer } from "./containers/agentChatAlternateModelContinuation.ts"

function originalAccountLabel(
  pause: QuotaPause | undefined,
  options: readonly CodevalancheChatModelOption[],
  inventory?: CodevalancheConfiguredConnectionInventory | null,
) {
  if (!pause?.connectionId) return null
  if (pause.connectionId.startsWith("cvconn_")) {
    if (inventory?.sources.accounts !== "current") return null
    const entries = inventory.entries.filter(entry => entry.connectionId === pause.connectionId)
    const [entry] = entries
    const harness = pause.provider === "codex" ? "codex" : pause.provider === "anthropic-cli" ? "claude-code" : null
    if (!harness || entries.length !== 1 || !entry || entry.driverId !== pause.provider || entry.harnessId !== harness
      || entry.method !== "official_login" || !entry.legacyConnectionId) return null
    if (entry.kind === "native_account") return t("studio.subscriptions.account.main")
    return entry.kind === "managed_account" && entry.profileId
      ? safeLabel(pause, entry.profileId, entry.label) : null
  }
  // An automatic choice may have no catalog row of its own. Only accept
  // an exact connection whose provider rows agree on a single label.
  const matches = options.filter(model => model.modelChoice?.driverId === pause.provider)
    .map(model => model.connections?.filter(row => row.connectionId === pause.connectionId) ?? [])
  if (matches.some(rows => rows.length > 1)) return null
  const accounts = matches.flat()
  const [account] = accounts
  if (!account || accounts.some(row => row.profileId !== account.profileId || row.alias !== account.alias)) return null
  // The catalog's default alias is the account reference, not a user-chosen label.
  if (account.profileId === "default") return t("studio.subscriptions.account.main")
  return safeLabel(pause, account.profileId, account.alias)
}

function safeLabel(pause: QuotaPause, profile: string, value: string) {
  const alias = typeof value === "string" ? value.trim() : ""
  if (!alias || /[@\\/:\p{C}]|^[a-f0-9]{32}$|^(?:acct|cvconn|user|org|team)[_-]/iu.test(alias)
    || alias === pause.connectionId || alias === profile) return null
  return resolveCodevalancheStudioFriendlyAccountLabel(pause.provider, alias) === alias
    ? t("studio.control.accountLabel", { provider: alias }) : null
}

export function CodevalancheStudioContinueAlternateModelOffer(input: {
  offer: AlternateModelOffer | null
  quotaPause?: QuotaPause
  options: readonly CodevalancheChatModelOption[]
  inventory?: CodevalancheConfiguredConnectionInventory | null
  limitFlags?: Readonly<Record<string, { severity: "reached" }>>
  busy: boolean
  stopNotice?: import("./containers/useAlternateModelContinuation.ts").AlternateModelContinuationHandle["stopNotice"]
  onCancelResume?: () => Promise<boolean>
  onContinue: (model: CodevalancheChatModelOption) => Promise<boolean>
}) {
  const { translator, resolution } = useCodevalancheLocalization()
  const [refusedOffer, setRefusedOffer] = useState<string | null>(null)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const clicking = useRef(false)
  const candidate = input.offer
    ? resolveCodevalancheAlternateModel(input.options, input.offer.failedModelId, input.limitFlags)
    : null
  const pause = input.quotaPause
  const paused = !!input.onCancelResume && (pause || (input.offer?.quotaReset !== undefined && !input.offer.failureCode))
  if (!candidate && !paused) return null
  const copy = alternateModelCopy(translator.locale, candidate?.label ?? "")
  const reset = Date.parse((pause ? pause.resetAt : input.offer?.quotaReset) ?? "")
  const source = input.options.find(model => model.id === (pause?.failedModelId ?? input.offer?.failedModelId)
    && (!pause || model.modelChoice?.driverId === pause.provider))
  const provider = pause?.provider === "codex" ? t("studio.subscriptions.provider.codex")
    : pause?.provider === "anthropic-cli" ? t("studio.subscriptions.provider.claude") : null
  const title = [provider, source?.label === provider ? null : source?.label].filter(Boolean).join(" · ")
  const account = originalAccountLabel(pause, input.options, input.inventory)
  const [observed, waiting, unknown] = QUOTA_PAUSE_STATUS[translator.locale]
  const formatTime = (time: number | string) => new Date(time).toLocaleString(translator.formattingLocale)
  const decision = pause
    ? !Number.isFinite(reset) ? unknown
      : (reset <= Date.now() ? waiting : QUOTA_RESUME_MESSAGES[translator.locale]).replace("{time}", formatTime(reset))
    : !Number.isFinite(reset) ? t("studio.conversationAdvisory.resetUnknown")
      : reset <= Date.now() ? t("studio.conversationAdvisory.resetPassed")
        : t("studio.conversationAdvisory.reset", { time: formatTime(reset) })
  const actionId = pause?.toolCallId ?? input.offer?.id ?? null
  return (
    <div role="status" dir={resolution.direction} data-testid="studio-continue-alternate-model"
      className="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2 text-platform-caption text-[var(--cv-fg)]">
      {paused ? <div className="flex w-full flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 break-words">{title ? <strong>{title} · </strong> : null}
          {account ? <><bdi>{account}</bdi> · </> : null}
          {pause?.observedAt ? observed.replace("{time}", formatTime(pause.observedAt)) + " " : null}
          {decision}</p>
        {!input.busy ? <Button variant="outline" type="button" size="sm" data-testid="cancel-auto-resume"
          onClick={async () => {
            if (clicking.current) return
            clicking.current = true
            try {
              setCancelError(await input.onCancelResume?.() ? null : actionId)
            } catch { setCancelError(actionId) }
            finally { clicking.current = false }
          }}>{t("studio.quota.cancelResume")}</Button> : null}
      </div> : null}
      {input.stopNotice ? <p role="alert">{t(input.stopNotice)}</p>
        : cancelError && cancelError === actionId ? <p role="alert">{t("studio.remaining.automation.error.cancelFailed")}</p>
        : refusedOffer && refusedOffer === actionId ? <p role="alert">{copy.refused}</p> : null}
      {candidate ? <><p className="min-w-0 flex-1">{copy.message}</p>
      <Button variant="native" size="unstyled" type="button" disabled={input.busy}
        className="min-h-8 max-w-full rounded-md px-2 py-1 text-start font-medium disabled:opacity-50"
        onClick={async () => {
          if (clicking.current || input.busy) return
          clicking.current = true
          try {
            const accepted = await input.onContinue(candidate)
            setRefusedOffer(accepted ? null : actionId)
          } catch { setRefusedOffer(actionId) }
          finally { clicking.current = false }
        }}>{copy.button}</Button></> : null}
    </div>
  )
}
