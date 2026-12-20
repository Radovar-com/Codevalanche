import { useId, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useCodevalancheStudioLocalization } from '@/lib/localization/codevalancheStudioLocalization'
import type { AgentHandoffEntry } from './agentHandoff'
import { readAgentHandoffMarker } from './agentHandoffMarker'

/** One original at a time, including messages that did not fit the editable summary. */
export function AgentHandoffSources({ entries, onConfirm }: {
  entries: readonly AgentHandoffEntry[]
  onConfirm: (quote: string) => void
}) {
  const {t} = useCodevalancheStudioLocalization()
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const id = useId()
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase()
    const result: number[] = []
    const reference = /^#[1-9]\d*$/.test(term)
    for (let i = entries.length - 1; i >= 0; i--) {
      if (reference ? term === '#' + (i + 1) : !term || entries[i]!.body.toLowerCase().includes(term)) result.push(i)
    }
    return result
  }, [entries, query])
  const index = matches[offset]
  const row = index === undefined ? null : entries[index]
  return <>
    <Input type="search" autoFocus aria-label={t('studio.remaining.search')} placeholder={t('studio.remaining.search')}
      value={query} onChange={event => { setQuery(event.target.value); setOffset(0) }} />
    {row && index !== undefined ? <>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span id={id} className="me-auto" aria-live="polite">
          {row.kind === 'user' ? t('studio.transfer.user') : row.kind === 'agent' ? t('studio.transfer.agent') : t('studio.core.activity')} #{index + 1} · {offset + 1}/{matches.length}
        </span>
        {offset > 0 && <Button variant="ghost" size="sm" onClick={()=>setOffset(offset-1)}>{t('studio.codeEditor.previous')}</Button>}
        {offset + 1 < matches.length && <Button variant="ghost" size="sm" onClick={()=>setOffset(offset+1)}>{t('studio.codeEditor.next')}</Button>}
      </div>
      <Textarea key={index} aria-labelledby={id} dir="auto" readOnly value={row.body} className="h-[32dvh] resize-none" />
      {row.kind === 'user' && row.body.trim() && !readAgentHandoffMarker(row.body) &&
        <Button className="h-auto min-h-8 whitespace-normal" variant="outline" onClick={()=>onConfirm(`#${index + 1} · ${row.body}`)}>{t('studio.handoff.insert')}</Button>}
    </> : <p role="status">{t('studio.steps.status.noMatches')}</p>}
  </>
}
