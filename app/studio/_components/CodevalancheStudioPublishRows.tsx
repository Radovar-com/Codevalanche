"use client"
import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys.ts"
export type PublishViewState = {
  available?: boolean; published?: boolean; pending?: boolean; repo?: string
  visibility?: "public" | "private"; url?: string; code?: string
  findings?: { file: string; line: number }[]
}
const errors: Record<string, string> = {
  ghMissing: "ghMissing", ghLogin: "ghLogin", occupied: "occupied", rights: "rights", buildFailed: "buildFailed",
  secrets: "secrets", scanBlocked: "scanBlocked", privatePlan: "privatePlan", basePath: "basePath",
  notStatic: "notStatic", assetPaths: "assetPaths", destinationChanged: "destinationChanged", accountChanged: "destinationChanged",
  confirmation: "confirmation", projectChanged: "confirmation", deployFailed: "deployFailed",
}
export function PublishRows(input: { state: PublishViewState; busy: boolean; allowStart?: boolean; onStart: () => void; onCheck: () => void }) {
  const { t } = useCodevalancheStudioLocalization()
  const state = input.state
  if (state.available === false && !state.code) return null
  const message = state.code ? t(`studio.publish.${errors[state.code] ?? "failed"}` as CodevalancheStudioLocaleKey) : null
  return <>
    <div data-publish-row className="flex min-h-[var(--cv-control-lg)] flex-wrap items-center justify-between gap-3 border-b border-[var(--cv-border-subtle)] px-3 py-2 text-sm">
      <span role={message ? "alert" : "status"} className="text-[var(--cv-fg)]">
        {message ?? (input.busy ? t("studio.publish.working") : state.pending ? t("studio.publish.pending") : state.url ? t("studio.publish.online") : t("studio.publish.benefit"))}
        {state.repo ? <> · <bdi>{state.repo}</bdi> · {t(state.visibility === "private" ? "studio.publish.private" : "studio.publish.public")}</> : null}
      </span>
      {!input.busy && input.allowStart !== false && !state.pending && (!state.code || (state.published && state.code === "deployFailed")) ? <Button size="sm" onClick={input.onStart}>{t(state.published ? "studio.publish.update" : "studio.publish.start")}</Button> : null}
      {!input.busy && (state.code || state.pending) ? <Button size="sm" variant="ghost" onClick={input.onCheck}>{t("studio.publish.check")}</Button> : null}
      {state.url && !state.code && !state.pending ? <a className="cv-text-target text-[var(--cv-fg)] underline" href={state.url} target="_blank" rel="noreferrer">{state.url}</a> : null}
    </div>
    {state.findings?.map(finding => <div data-publish-row key={`${finding.file}:${finding.line}`} className="border-b border-[var(--cv-border-subtle)] px-3 py-2 text-sm text-[var(--cv-fg)]"><bdi>{finding.file}</bdi> · {t("studio.publish.line", { line: finding.line })}</div>)}
  </>
}
