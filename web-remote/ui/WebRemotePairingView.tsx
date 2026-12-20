import { useState, type FormEvent, type ReactNode } from 'react'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { CodevalancheWebRemoteMatchingCode } from '../../app/studio/_components/CodevalancheWebRemoteMatchingCode'
import { ErrorBanner } from '../../app/_components/ErrorBanner'
import type { WebRemoteClientState } from '../client.mjs'
import type { WebRemoteTranslator } from '../localization'
export function WebRemotePairingView({ state, busy, t, pair, confirm, cancel, actions, notice, open = true }: {
  state: WebRemoteClientState; busy: boolean; t: WebRemoteTranslator; pair(code: string): Promise<void>; confirm(): Promise<void>; cancel(): Promise<void>; actions?:ReactNode; notice?:string|null; open?:boolean;
}) {
  const [code, setCode] = useState('')
  const waiting = ['pairing', 'matching', 'waiting', 'connecting'].includes(state.status)
  const matchingCode = /^\d{6}$/.test(state.matchingCode ?? '') ? state.matchingCode! : null
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!busy) { const value = code; setCode(''); void pair(value) }
  }
  const failure = state.status === 'error' ? t(state.error === 'web_remote_rate_limited' ? 'webRemote.rateLimited' : state.error === 'web_remote_code_invalid' ? 'webRemote.codeInvalid' : 'webRemote.unavailable') : null
  return <Dialog open={open} onOpenChange={value => { if (!value && waiting) void cancel() }}>
    <DialogContent showCloseButton={false} aria-describedby="wr-pair-help">
      <DialogHeader><DialogTitle>{t(waiting && state.status !== 'matching' ? 'webRemote.waiting' : 'webRemote.pairBrowser')}</DialogTitle>
        <DialogDescription id="wr-pair-help">{t(state.status === 'matching' ? 'webRemote.compareHelp' : waiting ? 'webRemote.waitingHelp' : 'webRemote.codeHelp')}</DialogDescription></DialogHeader>
    {state.status === 'revoked' && <ErrorBanner>{t('webRemote.accessEnded')}</ErrorBanner>}
    {state.status === 'expired' && <ErrorBanner>{t('webRemote.pairingExpired')}</ErrorBanner>}
    {failure && <ErrorBanner>{failure}</ErrorBanner>}
    {notice && state.status !== 'error' && <ErrorBanner>{notice}</ErrorBanner>}
      {waiting ? <>
        {matchingCode ? <CodevalancheWebRemoteMatchingCode code={matchingCode} t={t} /> : <p role="status">{t('webRemote.working')}</p>}
        {busy ? <p role="status">{t('webRemote.working')}</p> : <DialogFooter>{actions}<Button type="button" variant="secondary" onClick={() => void cancel()}>{t('webRemote.cancel')}</Button>
          {state.status === 'matching' && <Button type="button" onClick={() => void confirm()}>{t('webRemote.codesMatch')}</Button>}</DialogFooter>}
      </> : <form className="min-w-0 space-y-4" onSubmit={submit} aria-busy={busy}>
        <label className="block" htmlFor="wr-pairing-code">{t('webRemote.pairingCode')}</label>
        <Input className="font-mono uppercase tracking-widest" id="wr-pairing-code" name="pairing-code" dir="ltr" autoFocus autoComplete="one-time-code" autoCapitalize="characters"
          spellCheck={false} required maxLength={12} value={code} readOnly={busy} onChange={event => setCode(event.target.value)} />
        <DialogDescription>{t('webRemote.pairingNotice')}</DialogDescription>
        {busy ? <p role="status">{t('webRemote.working')}</p> : <DialogFooter>{actions}<Button type="submit">{t('webRemote.connect')}</Button></DialogFooter>}
      </form>}
    </DialogContent>
  </Dialog>
}
