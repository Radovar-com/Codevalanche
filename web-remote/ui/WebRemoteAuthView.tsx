import { useState, type FormEvent } from 'react'
import { Input } from '../../components/ui/input'
import { CodevalancheWelcomeView } from '../../app/_components/CodevalancheWelcomeView'
import { useCodevalancheStudioLocalization } from '../../lib/localization/codevalancheStudioLocalization'
import { useCodevalancheModalDialogFocus } from '../../app/studio/_components/codevalancheStudioModalDialogFocus'
import type { WebRemoteAuthState } from '../auth.mjs'
import type { WebRemoteTranslator } from '../localization'

type WebRemoteAuthFieldsProps = { t: WebRemoteTranslator; busy?: boolean } & (
  | { mfa: true; values?: { code: string; onCodeChange: (value: string) => void } }
  | { mfa: false; values?: { email: string; password: string; onEmailChange: (value: string) => void; onPasswordChange: (value: string) => void } }
)

/** Omitting values renders the same fields without credential entry or autofill. */
export function WebRemoteAuthFields(input: WebRemoteAuthFieldsProps) {
  const { t, busy } = input
  const editable = input.values !== undefined
  const fieldProps = { required: editable, readOnly: busy || !editable }

  if (input.mfa) {
    const { values } = input
    return <label className="block">{t('webRemote.verificationCode')}
      <Input {...fieldProps} autoFocus={editable} name={editable ? 'verification-code' : undefined}
        inputMode="numeric" autoComplete={editable ? 'one-time-code' : 'off'} pattern="[0-9]{6,10}"
        value={values?.code ?? ''} onChange={values && (event => values.onCodeChange(event.target.value))} />
    </label>
  }

  const { values } = input
  return <>
    <label className="block">{t('webRemote.email')}
      <Input {...fieldProps} name={editable ? 'email' : undefined} type="email"
        autoComplete={editable ? 'username' : 'off'} value={values?.email ?? ''}
        onChange={values && (event => values.onEmailChange(event.target.value))} />
    </label>
    <label className="block">{t('webRemote.password')}
      <Input {...fieldProps} name={editable ? 'password' : undefined} type="password"
        autoComplete={editable ? 'current-password' : 'off'} value={values?.password ?? ''}
        onChange={values && (event => values.onPasswordChange(event.target.value))} />
    </label>
  </>
}

export function WebRemoteAuthView({ state, busy, t, signIn, verify, google, cancel, notice }: {
  state: WebRemoteAuthState; busy: boolean; t: WebRemoteTranslator; notice?: string | null;
  signIn(email: string, password: string): Promise<void>; verify(code: string): Promise<void>; google(): Promise<void>; cancel(): Promise<void>;
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const [email, setEmail] = useState(''), [password, setPassword] = useState(''), [code, setCode] = useState('')
  const mfa = state.status === 'mfa'
  const cancelAuth = () => { setPassword(''); setCode(''); void cancel() }
  const focus = useCodevalancheModalDialogFocus<HTMLDivElement>({ open: true, onClose: () => { if (mfa && !busy) cancelAuth() } })
  function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    if (mfa) { const value = code; setCode(''); void verify(value) }
    else { const value = password; setPassword(''); void signIn(email, value) }
  }
  // Password and MFA inputs are necessary browser-only fields. The surrounding
  // welcome presentation, branding, provider controls and buttons are the EXE view.
  const fields = <form id="codevalanche-web-remote-auth-fields" className="space-y-2.5 text-start" onSubmit={submit} aria-busy={busy}>
    {mfa
      ? <WebRemoteAuthFields mfa={true} t={t} busy={busy} values={{ code, onCodeChange: setCode }} />
      : <WebRemoteAuthFields mfa={false} t={t} busy={busy} values={{ email, password, onEmailChange: setEmail, onPasswordChange: setPassword }} />}
    {busy ? <p role="status">{t('webRemote.working')}</p> : null}
  </form>
  return <CodevalancheWelcomeView studioT={studioT} dialogRef={focus.dialogRef} handleDialogKeyDown={focus.onKeyDown}
    showGoogle={!mfa && !busy} showEmail={!busy} showSignup={false} canSkip={false}
    title={mfa ? t('webRemote.mfa') : undefined} subtitle={mfa ? t(state.factorType === 'totp' ? 'webRemote.mfaHelp' : 'webRemote.signInHelp') : undefined}
    signInFields={fields} emailFormId="codevalanche-web-remote-auth-fields" emailLabel={mfa ? t('webRemote.verify') : undefined}
    isWaiting={mfa && !busy} statusMessage="" cancel={cancelAuth} welcomeNotice={notice}
    startAccountAuth={mode => { if (mode === 'google' && !busy) void google() }} />
}
