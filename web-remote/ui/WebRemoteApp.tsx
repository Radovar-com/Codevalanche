import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../../components/ui/button'
import { PageContainer } from '../../app/_components/PageContainer'
import { ErrorBanner } from '../../app/_components/ErrorBanner'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { SidebarActionButton } from '../../app/studio/_components/CodevalancheStudioConversationSidebarButtons'
import { Settings } from '@/components/ui/icons'
import { useCodevalancheLocalization } from '../../lib/localization/codevalancheLocalizationRuntime'
import { createBrowserRemoteViewerPreferencesStore } from '../../lib/browser-remote/browserRemoteViewerPreferences'
import { createDefaultCodevalancheDesktopLocalizationSettings, type CodevalancheDesktopLocalizationSettings } from '../../lib/desktop/localization/codevalancheDesktopLocalizationSettings'
import { WebRemoteStudioPresentation } from '../studioPresentation'
import type { WebRemoteClientState, WebRemoteResponse } from '../client.mjs'
import { createWebRemoteTranslator, resolveWebRemoteLocale, type WebRemoteCopyKey, type WebRemoteLocale } from '../localization'
import { readWebRemoteOptions } from './data'
import { createWebRemoteTextDeltaReader, readWebRemoteCatalog } from '../textDelta.mjs'
import type { RemoteOptions, WebRemoteRuntime } from './types'
import { WebRemotePairingView } from './WebRemotePairingView'
import { useWebRemoteRun } from './useWebRemoteRun'
import { useWebRemoteDrafts } from './useWebRemoteDrafts'
import { WebRemotePart } from './WebRemotePart'
export { WebRemotePart }
const WebRemoteAuthView = lazy(() => import('./WebRemoteAuthView').then(module => ({default:module.WebRemoteAuthView})))
const WebRemoteConversationView = lazy(() => import('./WebRemoteConversationView').then(module => ({default:module.WebRemoteConversationView})))
const WebRemotePreferences = lazy(() => import('./WebRemotePreferences').then(module => ({default:module.WebRemotePreferences})))
function ViewerSettingsButton({open}: {open():void}) {
  const {translator}=useCodevalancheLocalization()
  return <SidebarActionButton icon={Settings} label={translator.t('settings.dialog.settings')} onClick={open} />
}

export function WebRemoteApp({ runtime, pending = false, initialNotice = null, setupError = 'webRemote.setupRequired', initialLocale, initialTheme, redirect = url => window.location.assign(url) }: {
  runtime: WebRemoteRuntime | null; pending?: boolean; initialNotice?: WebRemoteCopyKey | null; setupError?: WebRemoteCopyKey;
  initialLocale?: WebRemoteLocale; initialTheme?: 'light' | 'dark'; redirect?: (url: string) => void;
}) {
  const viewer = useMemo(() => { try {return createBrowserRemoteViewerPreferencesStore(window.localStorage)} catch {return null} }, [])
  const [localization, setLocalization] = useState<CodevalancheDesktopLocalizationSettings>(() => ({...(viewer?.getSnapshot().localization ?? createDefaultCodevalancheDesktopLocalizationSettings()),...(initialLocale?{uiLocale:initialLocale}:{})}))
  const locale=resolveWebRemoteLocale(localization.uiLocale==='system' ? (typeof navigator==='undefined'?'en':navigator.language) : localization.uiLocale)
  const [preferencesOpen,setPreferencesOpen]=useState(false)
  const [remote, setRemote] = useState<WebRemoteClientState>(() => runtime?.client.state ?? { status: 'unpaired' })
  const [options, setOptions] = useState<RemoteOptions | null>(null), [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState<WebRemoteCopyKey | null>(initialNotice)
  const [, updateAuth] = useState(0)
  const operation = useRef(0), readSequence = useRef(0), alive = useRef(true), busyRef = useRef(false), lastActivity = useRef(0)
  const { text: draft, uncertain, edit, begin, confirm, markUncertain, reset: resetDrafts } = useWebRemoteDrafts(options, selectedId)
  const { activeRun, resetStops } = useWebRemoteRun(runtime, options, selectedId)
  const reset = useCallback(() => { resetDrafts(); resetStops() }, [resetDrafts, resetStops])
  // Streaming answers arrive as appended text once the catalog is held.
  const catalogReader = useRef(createWebRemoteTextDeltaReader())
  const t = useMemo(() => createWebRemoteTranslator(locale), [locale])
  const authState = runtime?.auth.state ?? { status: 'signed-out' as const }
  useEffect(() => {
    document.title = 'Codevalanche · ' + t('webRemote.title')
  }, [t])
  useEffect(() => { setNotice(initialNotice) }, [initialNotice])
  useEffect(() => {
    alive.current = true
    if (!runtime) return () => { alive.current = false }
    setRemote(runtime.client.state)
    const unsubscribe = runtime.client.subscribe(state => {
      if (!alive.current) return
      setRemote(state); updateAuth(value => value + 1)
      if (!['connected', 'offline', 'connecting'].includes(state.status)) {
        reset(); setSelectedId(null); setNotice(null)
      }
      if (state.status !== 'connected') { ++readSequence.current; setOptions(null); catalogReader.current = createWebRemoteTextDeltaReader() }
    })
    return () => { alive.current = false; ++operation.current; ++readSequence.current; unsubscribe() }
  }, [runtime, reset])
  const refreshOptions = useCallback(async (signal?: AbortSignal) => {
    if (!runtime || runtime.client.state.status !== 'connected') return false
    const sequence = ++readSequence.current
    const currentRead = () => alive.current && !signal?.aborted && sequence === readSequence.current && runtime.client.state.status === 'connected'
    let response: WebRemoteResponse
    try {
      response = await readWebRemoteCatalog(catalogReader.current, path => runtime.client.request({ method: 'GET', path, ...(signal ? { signal } : {}) }))
    } catch (error) {
      // A late failure belongs to the old session just like a late success.
      if (!currentRead()) return false
      throw error
    }
    if (!currentRead()) return false
    if (response.status !== 200) throw Error('web_remote_options_unavailable')
    setOptions(readWebRemoteOptions(response.body))
    setNotice(current => current === 'webRemote.unavailable' ? null : current)
    return true
  }, [runtime])
  useEffect(() => {
    if (!runtime || remote.status !== 'connected' || authState.status !== 'ready') return
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try { await refreshOptions(controller.signal) }
      catch { if (!controller.signal.aborted && alive.current) setNotice('webRemote.unavailable') }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5_000)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [runtime, remote.status, authState.status, refreshOptions])
  async function perform(action: () => Promise<unknown>, failure: WebRemoteCopyKey, success?: (value: unknown) => void) {
    if (!runtime || busyRef.current) return
    const current = ++operation.current
    busyRef.current = true; setBusy(true); setNotice(null)
    try {
      const value = await action()
      if (!alive.current || current !== operation.current) return
      success?.(value); updateAuth(value => value + 1); setRemote(runtime.client.state)
    } catch (error) {
      if (alive.current && current === operation.current) {
        const message = error instanceof Error ? error.message : ''
        const copy = message === 'web_remote_rate_limited' ? 'webRemote.rateLimited' : message === 'web_remote_pairing_expired' ? 'webRemote.pairingExpired' : message === 'web_remote_code_invalid' ? 'webRemote.codeInvalid' : failure
        setNotice(copy); updateAuth(value => value + 1)
        if (copy === 'webRemote.sendUnknown') markUncertain(true)
      }
    } finally { if (alive.current && current === operation.current) { busyRef.current = false; setBusy(false) } }
  }
  async function logout() {
    if (!runtime) return
    const current = ++operation.current
    ++readSequence.current; reset(); busyRef.current = true; setBusy(true); setOptions(null); setSelectedId(null); setNotice(null)
    let failed = false
    try { await runtime.client.logout() } catch { failed = true }
    finally { try { await runtime.auth.signOut() } catch { failed = true } }
    if (alive.current && current === operation.current) {
      setRemote(runtime.client.state); updateAuth(value => value + 1); setNotice(failed ? 'webRemote.unavailable' : null); busyRef.current = false; setBusy(false)
    }
  }
  async function cancelPairing() {
    if (!runtime) return
    const current = ++operation.current
    busyRef.current = true; setBusy(true); setNotice(null)
    try { await runtime.client.cancelPairing() }
    catch { if (alive.current && current === operation.current) setNotice('webRemote.unavailable') }
    finally { if (alive.current && current === operation.current) { setRemote(runtime.client.state); busyRef.current = false; setBusy(false) } }
  }
  function activity(event: { isTrusted: boolean }) {
    if (!event.isTrusted || !runtime || remote.status !== 'connected' || Date.now() - lastActivity.current < 30_000) return
    lastActivity.current = Date.now()
    void runtime.client.activity().catch(() => {})
  }
  async function send() {
    if (activeRun) return
    const conversation = options?.conversations.find(row => row.id === selectedId)
    const workspace = options?.workspaces.find(row => row.id === conversation?.workspaceId)
    const modelId = conversation?.modelId || options?.defaultModelId
    if (!runtime || !conversation || !workspace || !modelId || !draft.trim() || uncertain) return
    if (busyRef.current) return
    const commandId = begin()
    const body = { workspaceRoot: workspace.rootDir, prompt: draft, modelId, conversationId: conversation.id,
      ...(conversation.reasoningEffort ? { reasoningEffort: conversation.reasoningEffort } : {}), commandId }
    await perform(() => runtime.client.request({ method: 'POST', path: '/companion/runs', body }), 'webRemote.sendUnknown', value => {
      const response = value as WebRemoteResponse
      if (response.status === 403) { setNotice('webRemote.pcApprovalHelp'); return }
      if (response.status < 200 || response.status >= 300 || !response.body || typeof response.body !== 'object' || (response.body as { ok?: boolean }).ok === false) throw Error('web_remote_send_unknown')
      confirm(commandId); void refreshOptions().catch(() => setNotice('webRemote.unavailable'))
    })
  }
  const retryRead = () => perform(() => refreshOptions(), 'webRemote.unavailable', value => { if (value === true) { markUncertain(false); setNotice(null) } })
  const visibleNotice = notice ?? (uncertain ? 'webRemote.sendUnknown' : null)
  const viewerActions=<>
    {viewer?.getSnapshot().writable && <div><WebRemotePart name="viewer-settings" t={t}><ViewerSettingsButton open={()=>setPreferencesOpen(true)} /></WebRemotePart></div>}
    {runtime && authState.status === 'ready' && !busy && <Button type="button" variant="ghost" onClick={() => void logout()}>{t('webRemote.signOut')}</Button>}
  </>
  return <WebRemoteStudioPresentation locale={locale} localization={localization} initialTheme={initialTheme}>
    <PageContainer className="flex h-dvh !max-w-none flex-col !p-0">
    <div onPointerDownCapture={activity} onKeyDownCapture={activity} className="flex min-h-0 flex-1 flex-col bg-[var(--cv-bg)]">
      {remote.status === 'connected' && <div className="flex shrink-0 items-center justify-end gap-2 border-b border-[var(--cv-border-subtle)] px-4 py-1">{viewerActions}</div>}
      {visibleNotice && remote.status === 'connected' && <WebRemotePart name="notice" resetKey={visibleNotice} t={t}><ErrorBanner>{t(visibleNotice)}</ErrorBanner></WebRemotePart>}
      <Suspense fallback={<p role="status">{t('webRemote.working')}</p>}>
      <WebRemotePart name="main" t={t} resetKey={`${authState.status}:${remote.status}`}>
      {!runtime ? <Dialog open={!preferencesOpen}><DialogContent showCloseButton={false} aria-describedby="remote-setup"><DialogHeader><DialogTitle>{t('webRemote.title')}</DialogTitle>
        <DialogDescription id="remote-setup">{t(pending ? 'webRemote.working' : setupError)}</DialogDescription></DialogHeader><DialogFooter>{viewerActions}</DialogFooter></DialogContent></Dialog>
        : authState.status !== 'ready' ? <WebRemoteAuthView state={authState} busy={busy} t={t} notice={visibleNotice?t(visibleNotice):null}
          signIn={(email, password) => perform(() => runtime.auth.signIn(email, password), 'webRemote.signInFailed')}
          verify={code => perform(() => runtime.auth.verifyMfa(code), 'webRemote.signInFailed')}
          google={() => perform(() => runtime.auth.beginGoogleRedirect(), 'webRemote.signInFailed', value => redirect(String(value)))} cancel={logout} />
          : remote.status === 'connected' ? <>
            {options ? <WebRemoteConversationView activeRun={activeRun} options={options} selectedId={selectedId} select={id => { if (busyRef.current || selectedId === id) return; setSelectedId(id); setNotice(null) }}
              draft={draft} changeDraft={edit} send={send} busy={busy} uncertain={uncertain} retry={retryRead} t={t} locale={locale} />
              : <PageContainer><h1>{t('webRemote.conversations')}</h1><p role="status">{t('webRemote.working')}</p>
                {notice && !busy && <Button type="button" variant="outline" onClick={() => void retryRead()}>{t('webRemote.retry')}</Button>}</PageContainer>}
          </>
            : remote.status === 'offline' ? <Dialog open={!preferencesOpen}><DialogContent showCloseButton={false} aria-describedby="remote-offline"><DialogHeader><DialogTitle>{t('webRemote.offline')}</DialogTitle><DialogDescription id="remote-offline">{t('webRemote.offlineHelp')}</DialogDescription></DialogHeader>
              {visibleNotice && <ErrorBanner>{t(visibleNotice)}</ErrorBanner>}
              {busy ? <p role="status">{t('webRemote.working')}</p> : <DialogFooter>{viewerActions}<Button type="button" onClick={() => void perform(() => runtime.client.reconnect(), 'webRemote.unavailable')}>{t('webRemote.retry')}</Button>
                <Button type="button" variant="secondary" onClick={() => void cancelPairing()}>{t('webRemote.pairBrowser')}</Button></DialogFooter>}
            </DialogContent></Dialog>
              : <WebRemotePairingView open={!preferencesOpen} state={remote} busy={busy} t={t} notice={visibleNotice?t(visibleNotice):null} actions={viewerActions} pair={code => perform(() => runtime.client.pair(code), 'webRemote.unavailable')} confirm={() => perform(() => runtime.client.confirmPairing(), 'webRemote.unavailable')} cancel={cancelPairing} />}
      </WebRemotePart>
        {preferencesOpen && <WebRemotePart name="preferences" t={t}><WebRemotePreferences open close={()=>setPreferencesOpen(false)} settings={localization} onChange={next=>{
          if(viewer?.saveLocalization(next))setLocalization(next);else setNotice('webRemote.unavailable')
        }} /></WebRemotePart>}
      </Suspense>
    </div></PageContainer>
  </WebRemoteStudioPresentation>
}
