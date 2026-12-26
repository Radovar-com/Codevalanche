"use client"

import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import type { WebRemoteInvitation, WebRemoteOwnerCommand, WebRemoteSnapshot } from "@/lib/desktop/codevalancheDesktopWebRemoteContracts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { CodevalancheWebRemoteMatchingCode } from "../../_components/CodevalancheWebRemoteMatchingCode"

export type WebRemoteTranslate = (key: Extract<CodevalancheStudioLocaleKey, `webRemote.${string}`>, values?: Readonly<Record<string, string | number>>) => string
export function CodevalancheDesktopWebRemoteView(input: {
  snapshot: WebRemoteSnapshot | null
  busy: boolean
  error: string | null
  t: WebRemoteTranslate
  onCommand: (command: WebRemoteOwnerCommand) => void
  formatTime: (time: number) => string
  invitation: WebRemoteInvitation | null
}) {
  const { t, snapshot: state } = input
  const matching = state?.matching[0] ?? null
  return <section className={SETTINGS_GROUP_CLASS} data-testid="web-remote-settings" aria-busy={input.busy}>
    <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{t("webRemote.title")}</h3>
    <div className={SETTINGS_CARD_CLASS}>
      <div className="flex items-start justify-between gap-4 px-4 py-4">
        <div className="min-w-0 flex-1">
          <p className={SETTINGS_ROW_LABEL_CLASS}>{t("webRemote.description")}</p>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("webRemote.offHelp")}</p>
        </div>
        {state?.available && !input.busy ? <Switch checked={state.enabled} aria-label={t("webRemote.title")}
          onCheckedChange={checked => input.onCommand({ action: checked ? "enable" : "disable" })} /> : null}
      </div>
      {!state || input.busy ? <p className="px-4 pb-4 text-sm text-[var(--cv-fg-muted)]" role="status">{t("webRemote.working")}</p> : null}
      {state && !state.available ? <p className="px-4 pb-4 text-sm text-[var(--cv-fg-muted)]">{t("webRemote.accountRequired")}</p> : null}
      {input.error ? <p className="px-4 pb-4 text-sm text-[var(--cv-fg-muted)]" role="alert">
        {t(input.error === "web_remote_account_required" ? "webRemote.accountRequired" : input.error === "web_remote_rate_limited" ? "webRemote.rateLimited" : "webRemote.unavailable")}
      </p> : null}
      {state?.enabled ? <div className="border-t border-[var(--cv-border-subtle)] px-4 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <h4 className={SETTINGS_ROW_LABEL_CLASS}>{t("webRemote.approvedBrowsers")}</h4>
          {!input.busy && state.relay === "connected" ? <Button type="button" variant="secondary" onClick={() => input.onCommand({ action: "open-pairing" })}>{t("webRemote.pairBrowser")}</Button> : null}
        </div>
        {matching ? <div className="mb-4 space-y-3" data-testid="web-remote-pairing-matching">
          <CodevalancheWebRemoteMatchingCode code={matching.code} t={t} />
          <p className="text-sm text-[var(--cv-fg-muted)]">{t("webRemote.confirmInBrowser")}</p>
        </div> : input.invitation ? <div className="mb-4 space-y-3 rounded-[var(--cv-radius-panel)] bg-[var(--cv-bg)] p-4 text-center" data-testid="web-remote-pairing-code">
          <p className="text-xs text-[var(--cv-fg-muted)]">{t("webRemote.pairingCode")}</p>
          <p dir="ltr" className="font-mono text-3xl tracking-widest select-all">{input.invitation.code}</p>
          <p className="text-sm text-[var(--cv-fg-muted)]">{t("webRemote.pairingInstructions")}</p>
          <p className="text-xs text-[var(--cv-fg-muted)]">{t("webRemote.pairingNotice")}</p>
        </div> : null}
        {state.browsers.length === 0 ? <p className="py-2 text-sm text-[var(--cv-fg-muted)]">{t("webRemote.noBrowsers")}</p> : null}
        {state.browsers.map(browser => <div key={browser.requestId} className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--cv-border-subtle)] py-4 last:border-0" data-testid="web-remote-browser-row">
          <div className="min-w-0 flex-1 basis-48">
            <p className={SETTINGS_ROW_LABEL_CLASS}>{browser.browser} · {browser.os}</p>
            <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{browser.lastUsedAt === null ? t("webRemote.neverUsed") : t("webRemote.lastUsed", { time: input.formatTime(browser.lastUsedAt) })}</p>
          </div>
          {!input.busy ? <Button type="button" variant="ghost" onClick={() => input.onCommand({ action: "revoke", requestId: browser.requestId })}>{t("webRemote.revoke")}</Button> : null}
        </div>)}
        {state.browsers.length > 0 && !input.busy ? <Button type="button" variant="secondary" className="mt-4 h-auto min-h-[var(--cv-control-md)] max-w-full whitespace-normal" onClick={() => input.onCommand({ action: "logout-all" })}>{t("webRemote.logoutAll")}</Button> : null}
        <p className="mt-4 text-xs text-[var(--cv-fg-muted)]">{t("webRemote.expiryHelp")}</p>
      </div> : null}
    </div>
  </section>
}
