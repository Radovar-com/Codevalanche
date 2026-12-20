'use client'

import type { ComponentProps } from 'react'
import { Info } from '@/components/ui/icons'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { formatCodevalancheStudioNumber, translateCodevalancheStudio as studioT } from '@/lib/localization/codevalancheStudioLocalization'
import type { CodevalancheDiffStatCounts } from '@/lib/codevalanche/workspace/diff-stats/diffStatTypes'

/** Stateless: badge and popup consume the same accepted parent snapshot. */
export function CodevalancheStudioDiffStatsTrigger({totals,fileCount,countsCompleteness='exact',className,...props}: Omit<ComponentProps<typeof Button>,'children'> & {
  totals:CodevalancheDiffStatCounts|null
  fileCount:number
  countsCompleteness?:'exact'|'lower_bound'
}) {
  const added=totals?formatCodevalancheStudioNumber(totals.added):null
  const deleted=totals?formatCodevalancheStudioNumber(totals.deleted):null
  const count=formatCodevalancheStudioNumber(fileCount)
  // Keep the mathematical qualifier and numeral together, including in RTL copy.
  const visibleCount=countsCompleteness==='lower_bound'?`\u2066≥${count}\u2069`:count
  const label=totals?studioT('studio.diffStats.triggerCounts',{added:added!,deleted:deleted!}):studioT(countsCompleteness==='lower_bound'?'studio.diffStats.triggerAtLeastFiles':'studio.diffStats.triggerFiles',{count})
  return <Button variant="native" size="unstyled" type="button" aria-label={label} className={cn('inline-flex h-[var(--cv-control-sm)] min-w-0 items-center gap-1 rounded-[var(--cv-radius-control)] px-1 text-platform-caption tabular-nums ui-hover-surface',className)} {...props}>
    {totals?<><span className="text-[var(--cv-success)]" dir="ltr">+{added}</span><span className="text-[var(--cv-danger)]" dir="ltr">−{deleted}</span></>:<><span>{studioT('studio.diffStats.fileCount',{count:visibleCount})}</span><Info aria-hidden className="size-[var(--cv-icon)] shrink-0"/></>}
  </Button>
}
