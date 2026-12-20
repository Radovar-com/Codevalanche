'use client'

import { useCallback, useEffect, useState } from 'react'
import styles from './account.module.css'
import {Card} from '@/components/ui/card'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Banner} from '@/components/ui/banner'
import {StatusPill} from '@/components/ui/status'
import { useCodevalancheLocalization } from '../../lib/localization/codevalancheLocalizationRuntime.ts'
import { resolveCodevalancheHourCycleOptions } from '../../lib/localization/codevalancheTimeFormat.ts'
import { accountConfirmKeys, accountErrorKey, accountMethodLabel, accountStatusKey, isInsideCodevalancheApp, type AccountCopyKey, type AccountTranslate } from './accountPageCopy.ts'
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"

type Account = {
  user: { id: string; email: string | null; displayName: string; status: string; createdAt: string | null }
  devices: { id: string; displayName?: string; platform?: string; lastSeenAt?: string | null; startedAt?: string | null }[]
  signInMethods: { provider: string }[]
  connectedApplications?: { id: string; displayName: string }[]
  manageUrl?: string
}
type Capabilities = { configured: boolean; signup: boolean; enabledBrokers: string[] }
type Action = { action: 'revoke_device' | 'revoke_sessions' | 'revoke_application' | 'request_deletion'; deviceId?: string; clientId?: string }
const authUrl = (mode: string) => `${codevalancheRoutePath("/api/codevalanche/auth/web/start")}?mode=${encodeURIComponent(mode)}&returnTo=account`

function safeManageUrl(raw?: string) {
  try {
    const url = new URL(raw || '')
    return !url.username && !url.password && (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) ? url.href : null
  } catch { return null }
}

export default function AccountPage() {
  // #204: every word on the page is a bundle key, so the page follows the interface language the person chose.
  const { translator, presentation } = useCodevalancheLocalization()
  const t: AccountTranslate = (key, values) => translator.t(key, values)
  const formatDate = (value?: string | null) => value ? new Date(value).toLocaleString(translator.formattingLocale, resolveCodevalancheHourCycleOptions(presentation.timeFormat)) : t('studio.profile.notRecorded')
  const [account, setAccount] = useState<Account | null>(null)
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null)
  const [loading, setLoading] = useState(true)
  // The error and the notice are kept as keys, not as text: the sentence is looked up when it is drawn.
  const [errorKey, setErrorKey] = useState<AccountCopyKey | ''>('')
  const [noticeKey, setNoticeKey] = useState<AccountCopyKey | ''>('')
  const [pending, setPending] = useState<Action | null>(null)
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [profileName, setProfileName] = useState('')
  const [insideApp, setInsideApp] = useState(false)

  useEffect(() => {
    if (pending) document.getElementById('confirmation-heading')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [pending])

  useEffect(() => { setInsideApp(isInsideCodevalancheApp()) }, [])

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setErrorKey('')
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/accounts"), { cache: 'no-store', signal })
      const data = await response.json()
      if (!response.ok || !data.ok) {
        setAccount(null)
        setErrorKey(new URLSearchParams(window.location.search).has('authError') ? 'studio.accountPage.error.signInFailed' : accountErrorKey(data.reason))
      } else { setAccount(data); setProfileName(data.user.displayName || '') }
    } catch (e) {
      if (!(e instanceof Error && e.name === 'AbortError')) setErrorKey('studio.accountPage.error.unreachable')
    } finally { if (!signal?.aborted) setLoading(false) }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/auth/web/capabilities"), { cache: 'no-store', signal: controller.signal })
      .then(async response => { const data = await response.json(); if (!controller.signal.aborted) setCapabilities({ configured: response.ok, signup: data.signup === true, enabledBrokers: Array.isArray(data.enabledBrokers) ? data.enabledBrokers : [] }) })
      .catch(() => { if (!controller.signal.aborted) setCapabilities({ configured: false, signup: false, enabledBrokers: [] }) })
    return () => controller.abort()
  }, [load])

  const canSaveProfile = !busy && !loading && Boolean(profileName.trim()) && Boolean(account && (profileName !== account.user.displayName))

  async function saveProfile(event: React.FormEvent) {
    event.preventDefault()
    if (!canSaveProfile) return
    setBusy(true); setErrorKey(''); setNoticeKey('')
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/accounts"), {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'update_profile',displayName:profileName})})
      const data = await response.json()
      if (!response.ok || !data.ok) {setErrorKey(accountErrorKey(data.reason)); return}
      await load(); setNoticeKey('studio.accountPage.notice.profileSaved')
    } catch {setErrorKey('studio.accountPage.error.profileUnconfirmed')}
    finally {setBusy(false)}
  }

  async function submit() {
    if (!pending || busy || (pending.action === 'request_deletion' && confirmation !== 'DELETE')) return
    setBusy(true)
    setErrorKey('')
    setNoticeKey('')
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/accounts"), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...pending, ...(pending.action === 'request_deletion' ? { confirmation } : {}) }) })
      const data = await response.json()
      if (!response.ok || !data.ok) { setErrorKey(accountErrorKey(data.reason)); return }
      const action = pending.action
      setPending(null)
      setConfirmation('')
      setNoticeKey(accountConfirmKeys(action).notice)
      if (action === 'revoke_sessions') setAccount(null)
      else if (action !== 'request_deletion') await load()
    } catch { setErrorKey('studio.accountPage.error.requestUnconfirmed') }
    finally { setBusy(false) }
  }

  const manageUrl = safeManageUrl(account?.manageUrl)
  // #204: the only exit used to go to the website, even from inside the app, where the way back is the projects.
  const exit = insideApp
    ? { href: '/studio', label: t('studio.accountPage.backToApp') }
    : { href: 'https://codevalanche.com', label: t('studio.accountPage.backToWebsite') }
  return <main className={`${styles.page} ${!account ? styles.signedOut : ""}`}>
    <header className={styles.header}><a href={exit.href} className={styles.brand}>Codevalanche<span>{t('studio.accountPage.brandSuffix')}</span></a><Button asChild variant="ghost"><a href={exit.href}>{exit.label}</a></Button></header>
    <div className={styles.content}>
      <div className={styles.intro}><p className={styles.eyebrow}>{t('studio.accountPage.eyebrow')}</p><h1>{account ? t('studio.accountPage.titleSignedIn') : t('studio.accountPage.titleSignedOut')}</h1><p>{t('studio.accountPage.intro')}</p></div>
      {errorKey && <Banner tone="danger" className={styles.feedback}>{t(errorKey)}</Banner>}
      {errorKey === 'studio.accountPage.error.reauthRequired' && capabilities?.configured && <p><Button asChild variant="outline"><a href={`${authUrl('signin')}&reauthenticate=1`}>{t('studio.account.restoreFailedAction')}</a></Button></p>}
      {noticeKey && <Banner tone="success" className={styles.feedback}>{t(noticeKey)}</Banner>}
      {loading ? <p role="status" className={styles.loading}>{t('studio.accountPage.loading')}</p> : !account ? <Card asChild><section className={styles.section}>
        <h2>{t('studio.accountPage.signedOut.heading')}</h2><p>{t('studio.accountPage.signedOut.body')}</p>
        {capabilities?.configured ? <div className={styles.actions}><Button asChild><a href={authUrl('signin')}>{t('common.signIn')}</a></Button>{capabilities.signup && <Button asChild variant="outline"><a href={authUrl('signup')}>{t('studio.accountPage.createAccount')}</a></Button>}{capabilities.enabledBrokers.filter(mode => ['google', 'apple', 'github'].includes(mode)).map(mode => <Button asChild variant="outline" key={mode}><a href={authUrl(mode)}>{t('studio.account.continueWithProvider', { provider: mode[0].toUpperCase() + mode.slice(1) })}</a></Button>)}</div> : <p className={styles.muted}>{capabilities ? t('studio.accountPage.signInNotConfigured') : t('studio.accountPage.checkingSignIn')}</p>}
        <Button type="button" variant="ghost" onClick={() => window.location.reload()}>{t('common.tryAgain')}</Button>
      </section></Card> : <>
        <Card asChild><section className={styles.section}><div className={styles.sectionHeading}><div><p className={styles.eyebrow}>01 / {t('studio.accountPage.section.profile')}</p><h2>{account.user.displayName || t('studio.accountPage.profileFallbackName')}</h2></div><StatusPill>{t(accountStatusKey(account.user.status))}</StatusPill></div><dl className={styles.details}><div><dt>{t('studio.accountPage.email')}</dt><dd>{account.user.email || t('studio.accountPage.notProvided')}</dd></div><div><dt>{t('studio.accountPage.memberSince')}</dt><dd>{formatDate(account.user.createdAt)}</dd></div></dl>{busy && <p role="status">{t('studio.accountPage.saving')}</p>}<form onSubmit={saveProfile} className={styles.profileForm}><label className={styles.confirmLabel}>{t('studio.accountPage.displayName')}<Input readOnly={busy} maxLength={100} autoComplete="name" value={profileName} onChange={event => setProfileName(event.target.value)} /></label><p className={styles.hint}>{t('studio.accountPage.emailManaged')}</p>{canSaveProfile ? <Button type="submit" >{t('studio.accountPage.saveChanges')}</Button> : null}</form></section></Card>
        <Card asChild><section className={styles.section}><p className={styles.eyebrow}>02 / {t('studio.accountPage.section.security')}</p><h2>{t('studio.accountPage.signInMethods')}</h2>{account.signInMethods.length ? <ul className={styles.methods}>{account.signInMethods.map((method, index) => <li key={`${method.provider}-${index}`}><StatusPill>{accountMethodLabel(method.provider, t)}</StatusPill></li>)}</ul> : <p className={styles.muted}>{t('studio.accountPage.noMethods')}</p>}{manageUrl && <Button asChild variant="outline"><a href={manageUrl} target="_blank" rel="noopener noreferrer">{t('studio.accountPage.manageSecurity')}</a></Button>}<p className={styles.hint}>{t('studio.accountPage.securityHintLegacy')}</p></section></Card>
        <Card asChild><section className={styles.section}><div className={styles.sectionHeading}><div><p className={styles.eyebrow}>03 / {t('studio.accountPage.section.sessions')}</p><h2>{t('studio.accountPage.connectedDevices')}</h2></div>{!(busy) ? <Button type="button" variant="ghost"  onClick={() => void load()}>{t('common.refresh')}</Button> : null}</div><p className={styles.muted}>{t('studio.accountPage.sessionsHint')}</p>{account.devices.length ? <ul className={styles.devices}>{account.devices.map(device => <li key={device.id}><div><strong>{device.displayName || t('studio.accountPage.signedInSession')}</strong><p>{device.platform && device.platform !== 'unknown' ? `${device.platform} · ` : ''}{t('studio.accountPage.lastActive', { date: formatDate(device.lastSeenAt) })}</p></div>{!(busy) ? <Button type="button" variant="outline"  onClick={() => {setPending({ action: 'revoke_device', deviceId: device.id });setConfirmation('')}}>{t('studio.accountPage.signOutSession')}</Button> : null}</li>)}</ul> : <p className={styles.empty}>{t('studio.accountPage.noSessions')}</p>}{!(busy) ? <Button type="button" variant="outline"  onClick={() => {setPending({ action: 'revoke_sessions' });setConfirmation('')}}>{t('studio.accountPage.signOutAll')}</Button> : null}</section></Card>
        <Card asChild><section className={styles.section}><p className={styles.eyebrow}>04 / {t('studio.accountPage.section.apps')}</p><h2>{t('studio.accountPage.connectedApps')}</h2><p className={styles.muted}>{t('studio.accountPage.appsHint')}</p>{account.connectedApplications?.length ? <ul className={styles.devices}>{account.connectedApplications.map(app => <li key={app.id}><strong>{app.displayName}</strong>{!(busy) ? <Button type="button" variant="outline"  onClick={() => setPending({action: "revoke_application", clientId: app.id})}>{t('studio.accountPage.disconnect')}</Button> : null}</li>)}</ul> : <p className={styles.empty}>{t('studio.accountPage.noApps')}</p>}</section></Card><Card asChild><section className={`${styles.section} ${styles.danger}`}><p className={styles.eyebrow}>05 / {t('studio.accountPage.section.danger')}</p><h2>{t('studio.accountPage.section.danger')}</h2><h3>{t('studio.accountPage.deleteAccount')}</h3><p>{t('studio.accountPage.legacyDeletionHint')}</p><p className={styles.hint}>{t('studio.accountPage.legacyDeletionDetails')}</p>{!(busy) ? <Button type="button" variant="outline"  onClick={() => {setPending({ action: 'request_deletion' });setConfirmation('')}}>{t('studio.accountPage.requestDeletion')}</Button> : null}</section></Card>
        {pending && <Card asChild><section className={styles.confirmation} aria-labelledby="confirmation-heading"><h2 id="confirmation-heading">{t(accountConfirmKeys(pending.action).title)}</h2><p>{t(accountConfirmKeys(pending.action).body)}</p>{pending.action === 'request_deletion' && <label className={styles.confirmLabel}>{t('studio.accountPage.confirmation')}<Input readOnly={busy} autoFocus autoComplete="off" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>}<div className={styles.actions}>{!(busy || (pending.action === 'request_deletion' && confirmation !== 'DELETE')) ? <Button type="button"  onClick={() => void submit()}>{busy ? t('studio.accountPage.saving') : t('studio.accountPage.confirmButton')}</Button> : null}{!(busy) ? <Button type="button" variant="outline"  onClick={() => setPending(null)}>{t('common.cancel')}</Button> : null}</div></section></Card>}
      </>}
      <footer className={styles.footer}>{t('studio.accountPage.footer')}</footer>
    </div>
  </main>
}
