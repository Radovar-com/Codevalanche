"use client"

import { useContext, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { CircleCheck, Monitor, SearchCheck, Warning } from "@/components/ui/icons"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { usePageAnnotationMeasurement, type MeasurementPage, type MeasurementResult } from "./usePageAnnotationMeasurement"
import { buildCodevalancheNativeAnnotationSessionKey } from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { isVisualProofLocalUrl } from "@/lib/codevalanche/workspace/workspaceVisualProofPolicy.ts"
import { buildAnnotationMeasurementScript, originalMeasurements } from "@/lib/codevalanche/workspace/pageAnnotationRecheck.ts"
import { StudioAnnotationChipsContext, type StudioAnnotationSentMark } from "./containers/useStudioAnnotationChips"

type Props = { page: MeasurementPage; epoch: number; className?: string }
type Mark = StudioAnnotationSentMark & { number: number }

export function PageAnnotationRecheck({ page, epoch, className }: Props) {
  const sink = useContext(StudioAnnotationChipsContext)
  if (!page.recheckScope || !sink?.sent.length || !isVisualProofLocalUrl(page.url)) return null
  const key = buildCodevalancheNativeAnnotationSessionKey(page)
  const { pathname, search, hash } = new URL(page.url)
  const marks = sink.sent.flatMap((mark, i) => mark.state === "done" && mark.previewKey === key &&
    mark.evidence.previewKey === key && mark.evidence.pageRoute === pathname + search + hash &&
    mark.recheck && mark.recheck.scope === page.recheckScope && mark.recheck.epoch < epoch
    ? [{ ...mark, number: i + 1 }] : [])
  if (!marks.length) return null
  // A new document, conversation, or completed turn discards the old report and any pending reply.
  return <Compare key={JSON.stringify([page.recheckScope, key, epoch, marks.map(m => m.id)])}
    page={page} className={className} marks={marks} />
}

function Compare({ page, marks, className }: Omit<Props, "epoch"> & { marks: Mark[] }) {
  const [report, setReport] = useState<MeasurementResult>(null)
  const { measure, cancel } = usePageAnnotationMeasurement(page)
  const title = t("studio.previewAnnotation.recheck.action")
  const check = () => measure(ticket => buildAnnotationMeasurementScript(page.url, marks.map(m => m.evidence), ticket), marks.length, setReport)
  const rows = report && typeof report === "object" ? marks.map(({id, number, evidence}, i) => {
    const original = originalMeasurements(evidence)
    const sameView = original && original.viewport.every((v, j) => v === report.viewport[j])
    const current = sameView ? report.sizes[i] : null
    const label = [evidence.ariaLabel, evidence.text].find(value => typeof value === "string" && value.trim())?.slice(0,120)
    return { id, number, label: label || t("studio.previewAnnotation.popover.element"), original, sameView, current }
  }) : []
  return <>
    <Button type="button" variant="native" size="unstyled" className={className} onClick={check}
      title={title} aria-label={title} data-testid="page-annotation-recheck">
      <SearchCheck className="size-[var(--cv-icon)]" />
    </Button>
    {report && <Dialog open onOpenChange={open => {
      if (!open) { cancel(); setReport(null) }
    }}>
      <DialogContent closeLabel={t("studio.core.close")} className="max-h-[80dvh] grid-cols-1 gap-3 overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription role="status" className="flex flex-wrap items-center justify-between gap-2 text-platform-caption">
            {report === "waiting" ? t("studio.core.loading") :
              report === "failed" ? t("studio.visualProof.unavailable") : <>
                <span>{t("studio.previewAnnotation.recheck.compared", { count: rows.filter(row => row.current).length + "/" + rows.length })}</span>
                <span className="flex items-center gap-1">
                  <Monitor aria-hidden="true" /><span className="sr-only">{t("studio.remaining.viewport")}</span>
                  <bdi dir="ltr">{formatViewport(report.viewport)}</bdi>
                </span>
              </>}
          </DialogDescription>
        </DialogHeader>
        {rows.length > 0 && <div data-testid="page-annotation-results" className="divide-y divide-[var(--cv-border-subtle)] border-t border-[var(--cv-border-subtle)] text-sm">
          {rows.map(({id, number, label, original, sameView, current}) =>
            <section key={id} className="space-y-2 py-3 last:pb-0">
              <h3 className="flex items-center gap-2 font-semibold">
                {current ? <CircleCheck aria-hidden="true" className="shrink-0 text-[var(--cv-success)]" />
                  : <Warning aria-hidden="true" className="shrink-0 text-[var(--cv-warning)]" />}
                <span className="min-w-0 break-words">{number}. <bdi>{label}</bdi></span>
              </h3>
              {!original || !current ?
                <p className="ps-6 text-[var(--cv-fg-secondary)]">{!original ? t("studio.favorites.unavailable") :
                  !sameView ? <>{t("studio.previewAnnotation.recheck.resize")} <bdi dir="ltr">{formatViewport(original.viewport)}</bdi></> :
                    t("studio.previewAnnotation.recheck.unmatched")}</p> :
                <table aria-label={label} className="w-full table-fixed break-words text-end tabular-nums">
                  <thead className="text-platform-caption text-[var(--cv-fg-secondary)]">
                    <tr><th/><th scope="col" className="text-end font-normal">{t("studio.visualProof.before")}</th>
                      <th scope="col" className="text-end font-normal">{t("studio.visualProof.after")}</th></tr>
                  </thead>
                  <tbody>{[
                    [t("studio.previewAnnotation.popover.size"), dimensions(original.size), dimensions(current)],
                    [t("studio.previewAnnotation.tweak.property.font-size"), pixels(original.size[2]), pixels(current[2])],
                  ].map(([name,before,after]) => <tr key={name}>
                    <th scope="row" className="py-1 text-start font-normal">{name}</th>
                    <td className="text-[var(--cv-fg-secondary)]"><bdi dir="ltr">{before}</bdi></td>
                    <td className={before === after ? "" : "font-semibold"}><bdi dir="ltr">{after}</bdi></td>
                  </tr>)}</tbody>
                </table>}
            </section>)}
        </div>}
      </DialogContent>
    </Dialog>}
  </>
}

const round = (n: number) => Math.round(n * 100) / 100
const dimensions = ([width, height]: number[]) => `${round(width)} × ${round(height)} px`
const pixels = (value: number) => `${round(value)} px`
const formatViewport = (view: number[]) => `${dimensions(view)} · ${round(view[2])}×`
