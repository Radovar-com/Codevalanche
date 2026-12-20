import type { WebRemoteTranslate } from '../settings/_components/CodevalancheDesktopWebRemoteView'

/** One matching-code presentation, used by the EXE approval and the browser. */
export function CodevalancheWebRemoteMatchingCode({ code, t }: { code: string; t: WebRemoteTranslate }) {
  return <div className="rounded-xl bg-[var(--cv-bg)] py-6 text-center">
    <p className="mb-2 text-xs text-[var(--cv-fg-muted)]">{t('webRemote.matchingCode')}</p>
    <p dir="ltr" className="font-mono text-3xl tracking-widest" data-testid="web-remote-matching-code">{code.slice(0,3)} {code.slice(3)}</p>
  </div>
}
