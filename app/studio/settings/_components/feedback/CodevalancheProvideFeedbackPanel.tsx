"use client"

import { useEffect, useRef, useState, useSyncExternalStore } from "react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"

import { useCodevalancheFeedbackAccountContext, CodevalancheFeedbackAccountContextStatus, codevalancheFeedbackAccountContextStatusKey } from "./codevalancheFeedbackAccountContext"
import {
  checkCodevalancheFeedbackDraft,
  codevalancheFeedbackFailureKey,
  sendCodevalancheAccountFeedback,
  toCodevalancheAccountFeedbackCategory,
} from "./codevalancheAccountFeedbackSend"
import {
  resolveCodevalancheFeedbackPlatform,
  submitCodevalancheFeedback,
} from "./codevalancheFeedbackSubmit"
import { resolveFeedbackServiceOrigin } from "@/lib/codevalanche/session/codevalancheServiceOrigin.ts"
import { getCodevalancheSessionSnapshot, getCodevalancheSessionServerSnapshot, subscribeToCodevalancheSession } from '@/lib/codevalanche/session/codevalancheSessionStore.ts'
import { restoreDesktopAccountSignalConsent, setDesktopAccountSignalConsent, recordDesktopAccountSignalActivity, sendDesktopAccountSignalFeedback, isDesktopAccountSignalContextCurrent, isDesktopAccountSignalsEnabled } from '@/lib/codevalanche/session/codevalancheDesktopAccountSignalsClient.ts'
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization";
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys"
import { SETTINGS_CARD_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"

import { accountSignalText, type AccountSignalCopyKey } from "@/lib/codevalanche/session/codevalancheAccountSignalCopy.ts"
import { readDesktopAnalyticsConsent, setDesktopAnalyticsConsent, recordDesktopAccountEvent } from "@/lib/codevalanche/session/codevalancheDesktopAccountAnalytics"
import { clearCodevalancheErrorReportQueue, readLastCodevalancheErrorReport, setCodevalancheErrorReportsConsent } from "@/lib/codevalanche/errorReports/codevalancheErrorReports.ts"

const FEEDBACK_CATEGORY_COPY_KEYS: Record<"account_provider" | "local_ai" | "app_performance_stability" | "device_connection" | "feature_request" | "something_else", {
  readonly label: CodevalancheSettingsTranslationKey
  readonly description: CodevalancheSettingsTranslationKey
}> = {
  account_provider: {
    label: "settings.feedback.categories.accountProvider.label",
    description: "settings.feedback.categories.accountProvider.description",
  },
  local_ai: {
    label: "settings.feedback.categories.localAi.label",
    description: "settings.feedback.categories.localAi.description",
  },
  app_performance_stability: {
    label: "settings.feedback.categories.appPerformanceStability.label",
    description: "settings.feedback.categories.appPerformanceStability.description",
  },
  device_connection: {
    label: "settings.feedback.categories.deviceConnection.label",
    description: "settings.feedback.categories.deviceConnection.description",
  },
  feature_request: {
    label: "settings.feedback.categories.featureRequest.label",
    description: "settings.feedback.categories.featureRequest.description",
  },
  something_else: {
    label: "settings.feedback.categories.somethingElse.label",
    description: "settings.feedback.categories.somethingElse.description",
  },
}

const FEEDBACK_CATEGORY_IDS = Object.keys(FEEDBACK_CATEGORY_COPY_KEYS) as (keyof typeof FEEDBACK_CATEGORY_COPY_KEYS)[]

export function CodevalancheProvideFeedbackPanel() {
  const [feedbackType, setFeedbackType] = useState("something_else")
  const [description, setDescription] = useState("")
  const [sendConsent, setSendConsent] = useState(false)
  const [sendStatus, setSendStatus] = useState<{ ok: boolean; message: CodevalancheSettingsMessage | null; signalCopy?: AccountSignalCopyKey; text?: string } | null>(null)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  // A draft edit retires its previous result before React renders the new text.
  const draftEpoch = useRef(0)
  const serviceOrigin = resolveFeedbackServiceOrigin(process.env.NEXT_PUBLIC_CODEVALANCHE_ACCOUNTS_ORIGIN)
  // The signed-in account is read with or without the account v2 opt-in: feedback
  // from a signed-in account is delivered under that account either way.
  const { session, authorized, sessionGeneration } = useSyncExternalStore(subscribeToCodevalancheSession, getCodevalancheSessionSnapshot, getCodevalancheSessionServerSnapshot)
  const signedInAccount = authorized && session?.identitySource === 'supabase-account'
  const accountEligible = isDesktopAccountSignalsEnabled() && signedInAccount
  // Without v2 the account route forwards the reviewed text to the account
  // service the app signed in with; no account context read is needed.
  const directAccount = signedInAccount && !isDesktopAccountSignalsEnabled()
  const feedbackContext = useCodevalancheFeedbackAccountContext({ eligible: accountEligible, userId: session?.userId ?? null,
    identityKey: JSON.stringify([authorized, session?.userId, session?.identitySource, session?.sourceVersion, sessionGeneration]) })
  const signalContext = feedbackContext.context
  const [savingAnalytics, setSavingAnalytics] = useState(false)
  const accountEpoch = useRef(0)
  const consentEpoch = useRef(0)
  // Preserve local Guest/Legacy preferences and the explicitly configured
  // Legacy transport. A Supabase actor never falls back after a failed v2 read.
  const legacyService = !accountEligible && !signalContext && Boolean(serviceOrigin)
  const legacyFeedback = legacyService && !directAccount
  const [analyticsConsent, setAnalyticsConsent] = useState(false)
  useEffect(() => {
    accountEpoch.current++
    consentEpoch.current++
    setAnalyticsConsent(false); setSendConsent(false); setSendStatus(null); setSavingAnalytics(false); setSending(false)
    if (!accountEligible) setAnalyticsConsent(readDesktopAnalyticsConsent())
    return () => { accountEpoch.current++ }
  }, [authorized, session?.userId, session?.identitySource, session?.sourceVersion, sessionGeneration])
  useEffect(() => { if (signalContext) setAnalyticsConsent(restoreDesktopAccountSignalConsent(signalContext, window.localStorage)) }, [signalContext])
  useEffect(() => { setSendConsent(false); setSendStatus(null) }, [description, feedbackType])
  // Diagnostics parked by the studio recovery screen ("Send feedback" on the
  // render-failure card) land in the description, once, so the user does not
  // retype what the screen already knew.
  useEffect(() => {
    if (typeof window === "undefined") return
    let parked: string | null
    try {
      const storage = window.sessionStorage
      const key = "codevalanche-studio-pending-feedback-diagnostics"
      parked = storage.getItem(key)
      if (!parked) return
      storage.removeItem(key)
    } catch (error) {
      // Access to this optional handoff may be denied. Manual feedback still works.
      if (error instanceof DOMException && error.name === "SecurityError") return
      throw error
    }
    draftEpoch.current++
    setFeedbackType("app_performance_stability")
    setDescription((current) => current.trim() ? current : parked)
  }, [])
  const helper = FEEDBACK_CATEGORY_IDS.includes(feedbackType as never) ? settingsT(FEEDBACK_CATEGORY_COPY_KEYS[feedbackType as keyof typeof FEEDBACK_CATEGORY_COPY_KEYS].description) : ""

  function changeFeedbackType(value: string) {
    if (value !== feedbackType) draftEpoch.current++
    setFeedbackType(value)
  }

  function changeDescription(value: string) {
    if (value !== description) draftEpoch.current++
    setDescription(value)
  }

  async function sendFeedback() {
    if (sendingRef.current) return
    // Every refusal is said in plain words; the button is never greyed out.
    const draftProblem = checkCodevalancheFeedbackDraft({ description, consent: sendConsent })
    if (draftProblem) { setSendStatus({ ok: false, message: createCodevalancheSettingsMessage(draftProblem) }); return }
    if (accountEligible && !signalContext) { setSendStatus({ ok: feedbackContext.state === "loading", message: createCodevalancheSettingsMessage(codevalancheFeedbackAccountContextStatusKey(feedbackContext.state)) }); return }
    if (!signalContext && !directAccount && !legacyFeedback) { setSendStatus({ ok: false, message: createCodevalancheSettingsMessage("settings.feedback.signInToSend") }); return }
    const epoch = accountEpoch.current
    const submittedDraftEpoch = draftEpoch.current
    const isCurrentDraft = () => epoch === accountEpoch.current && submittedDraftEpoch === draftEpoch.current
    sendingRef.current = true
    setSending(true)
    setSendStatus(null)
    try {
      const category = toCodevalancheAccountFeedbackCategory(feedbackType)
      const id = signalContext ? await sendDesktopAccountSignalFeedback(signalContext, { description, consent: sendConsent, category })
        : directAccount ? await sendCodevalancheAccountFeedback({ description, category, consent: sendConsent }).then(() => null)
        : await submitCodevalancheFeedback({
          origin: serviceOrigin, description, consent: sendConsent,
          category: feedbackType === "feature_request" ? "idea" : feedbackType === "something_else" ? "other" : "bug",
          platform: resolveCodevalancheFeedbackPlatform(typeof navigator === "undefined" ? null : navigator),
        })
      if (!isCurrentDraft() || (signalContext && !isDesktopAccountSignalContextCurrent(signalContext))) return
      setSendStatus(id === null ? { ok: true, message: null, signalCopy: 'receivedWithoutReference' } : { ok: true, message: createCodevalancheSettingsMessage("settings.feedback.received", { id }) })
      setSendConsent(false)
    } catch (error) {
      if (!isCurrentDraft()) return
      // The anonymous service's refusals are already the person's sentence (settings.feedback.*);
      // a transport TypeError or a parse SyntaxError is not, so it gets the generic sentence.
      setSendStatus({ ok: false, message: createCodevalancheSettingsMessage(codevalancheFeedbackFailureKey(error)) })
    } finally { sendingRef.current = false; if (epoch === accountEpoch.current) setSending(false) }
  }

  return (
    <div className={SETTINGS_PAGE_CLASS} data-testid="codevalanche-provide-feedback">
      {/* A title only (owner, 12 Oct 2026); the actions below say what each one does. */}
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.feedback.title")}</h2>

      <div className={SETTINGS_CARD_CLASS}><div className="space-y-6 p-4">
        <div className="space-y-3">
          <label htmlFor="codevalanche-feedback-type" className="block text-sm font-medium text-[var(--cv-fg)]">{settingsT("settings.feedback.feedbackType")}</label>
          <Select value={feedbackType} disabled={Boolean(signalContext) && sending} onValueChange={changeFeedbackType}>
            <SelectTrigger id="codevalanche-feedback-type" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FEEDBACK_CATEGORY_IDS.map((id) => (
                <SelectItem key={id} value={id}>{settingsT(FEEDBACK_CATEGORY_COPY_KEYS[id].label)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-3">
          <label htmlFor="codevalanche-feedback-description" className="block text-sm font-medium text-[var(--cv-fg)]">{settingsT("settings.feedback.shortDescription")}</label>
          <Textarea id="codevalanche-feedback-description" rows={5} value={description} disabled={Boolean(signalContext) && sending} aria-describedby="codevalanche-feedback-description-help" onChange={(event) => changeDescription(event.target.value)} />
          <p id="codevalanche-feedback-description-help" aria-live="polite" className="text-xs text-[var(--cv-fg-muted)]">{helper}</p>
        </div>

        <section className="space-y-3 border-t border-[var(--cv-border-subtle)] pt-4" aria-label={settingsT("settings.feedback.sendFeedback")}>
          <h3 className="text-sm font-medium">{settingsT("settings.feedback.sendToCodevalanche")}</h3>
          {accountEligible && !signalContext ? <CodevalancheFeedbackAccountContextStatus state={feedbackContext.state} onRetry={feedbackContext.retry} />
            : <p className="text-xs text-[var(--cv-fg-secondary)]">{signalContext || directAccount ? accountSignalText('identifiedSendPrivacy') : legacyFeedback ? settingsT("settings.feedback.sendPrivacy") : settingsT("settings.feedback.signInToSend")}</p>}
          <label className="flex items-start gap-2 text-xs">
            <Checkbox checked={sendConsent} onChange={event => setSendConsent(event.target.checked)} />
            {settingsT("settings.feedback.sendConsent")}
          </label>
          <Button type="button" aria-busy={sending} onClick={() => void sendFeedback()}>{sending ? settingsT("settings.feedback.sending") : settingsT("settings.feedback.submit")}</Button>
          {sendStatus ? <p role={sendStatus.ok ? "status" : "alert"} className={sendStatus.ok ? "text-xs" : "text-xs text-[var(--cv-danger)]"}>{sendStatus.signalCopy ? accountSignalText(sendStatus.signalCopy) : sendStatus.message ? translateCodevalancheSettingsMessage(sendStatus.message) : sendStatus.text ?? ""}</p> : null}
        </section>
        {signalContext || legacyService ? (
        <section className="space-y-2 border-t border-[var(--cv-border-subtle)] pt-4" aria-label={settingsT("settings.feedback.usageAnalytics")}>
          <label className="flex items-center justify-between gap-3 text-sm font-medium">{settingsT("settings.feedback.shareAnalytics")}
            <Switch aria-label={settingsT("settings.feedback.shareAnalytics")} aria-busy={signalContext ? savingAnalytics : undefined} checked={analyticsConsent} onCheckedChange={enabled => {
              // One switch, 8 Nov 2026: usage statistics and error reports go on and off together.
              if(!signalContext){try{setDesktopAnalyticsConsent(enabled);setCodevalancheErrorReportsConsent(enabled);setAnalyticsConsent(enabled);if(enabled)void recordDesktopAccountEvent('app_opened')}catch{setCodevalancheErrorReportsConsent(false);setAnalyticsConsent(false);setSendStatus({ok:false,message:createCodevalancheSettingsMessage('settings.feedback.analyticsSaveFailed')})}return}
              if (!enabled) setCodevalancheErrorReportsConsent(false)
              const epoch = accountEpoch.current, choice = ++consentEpoch.current
              setAnalyticsConsent(enabled)
              setSavingAnalytics(true)
              void setDesktopAccountSignalConsent(enabled, signalContext, window.localStorage).then(confirmed => {
                if (epoch !== accountEpoch.current || choice !== consentEpoch.current || !isDesktopAccountSignalContextCurrent(signalContext)) return
                if (confirmed) { setAnalyticsConsent(enabled); setCodevalancheErrorReportsConsent(enabled); if (enabled) void recordDesktopAccountSignalActivity(signalContext, window.localStorage) }
                else { setSendStatus({ok:false,message:createCodevalancheSettingsMessage("settings.feedback.analyticsSaveFailed")});setAnalyticsConsent(false) }
              }).finally(() => { if (epoch === accountEpoch.current && choice === consentEpoch.current) setSavingAnalytics(false) })
            }} />
          </label>
          <p className="text-xs text-[var(--cv-fg-secondary)]">{signalContext ? accountSignalText('identifiedAnalyticsPrivacy') : settingsT("settings.feedback.analyticsPrivacy")}</p>
          {savingAnalytics ? <p role="status" className="text-xs text-[var(--cv-fg-secondary)]">{accountSignalText('analyticsSaving')}</p> : null}
          {analyticsConsent ? <CodevalancheErrorReportControls /> : null}
        </section>
        ) : null}
      </div></div>
    </div>
  )
}

/**
 * Under "Help improve the app" while it is on: the exact last report that
 * left this computer, and a way to drop the ones still waiting.
 */
function CodevalancheErrorReportControls() {
  const [shown, setShown] = useState<string | null>(null)
  const [cleared, setCleared] = useState(false)
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" aria-expanded={shown !== null} onClick={() => {
          if (shown !== null) { setShown(null); return }
          const last = readLastCodevalancheErrorReport()
          setShown(last ? JSON.stringify({ ...last }, null, 2) : "")
        }}>{settingsT("settings.feedback.lastReport")}</Button>
        <Button type="button" variant="outline" size="sm" onClick={() => { clearCodevalancheErrorReportQueue(); setCleared(true) }}>{settingsT("settings.feedback.clearReports")}</Button>
      </div>
      {shown !== null ? (shown
        ? <pre className="overflow-x-auto rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] p-3 text-xs" data-testid="codevalanche-error-report-last">{shown}</pre>
        : <p className="text-xs text-[var(--cv-fg-secondary)]">{settingsT("settings.feedback.lastReportNone")}</p>) : null}
      {cleared ? <p role="status" className="text-xs text-[var(--cv-fg-secondary)]">{settingsT("settings.feedback.reportsCleared")}</p> : null}
    </div>
  )
}
