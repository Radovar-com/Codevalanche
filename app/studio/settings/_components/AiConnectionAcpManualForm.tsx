"use client"

import { useEffect, useId, useRef, useState } from "react"
import { z } from "zod"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import type { AiConnectionsConnectValues, AiConnectionsAcpCredentialOption } from "./aiConnectionsUiContracts"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS, AI_CONNECTION_FIELD_CLASS } from "./aiConnectionsPresentation"

const argsSchema = z.array(z.string().max(16_384).refine(value => !value.includes("\0"))).max(256)
const settingsSchema = z.record(z.string(), z.string().max(16_384).refine(value => !value.includes("\0"))).refine(value =>
  Object.keys(value).length <= 128 && Object.keys(value).every(name => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)
    && !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/iu.test(name)))

/** Advanced input stays uncontrolled; it is data for a literal launcher, never shell source. */
export function AiConnectionAcpManualForm({ onSubmit, credentials = [] }: {
  onSubmit: (values: AiConnectionsConnectValues) => void
  credentials?: readonly AiConnectionsAcpCredentialOption[]
}) {
  const id = useId(), name = useRef<HTMLInputElement>(null), command = useRef<HTMLInputElement>(null)
  const args = useRef<HTMLTextAreaElement>(null), settings = useRef<HTMLTextAreaElement>(null)
  const [useCredential, setUseCredential] = useState(false), [credentialId, setCredentialId] = useState(""), [credentialOpen, setCredentialOpen] = useState(false)
  const credential = useRef<HTMLButtonElement>(null)
  const chosen = credentials.find(option => option.connectionId === credentialId)
  // A removed key never silently hands its place to a remaining key.
  useEffect(() => { if (credentialId && !chosen) setCredentialId("") }, [credentialId, chosen])
  function invalid(field: HTMLInputElement | HTMLTextAreaElement | null) {
    field?.setCustomValidity(t("settings.aiConnections.acpInvalidFields")); field?.reportValidity()
  }
  function read<T>(field: HTMLTextAreaElement | null, schema: z.ZodType<T>, empty: string): T | undefined {
    try {
      const result = schema.safeParse(JSON.parse(field?.value.trim() || empty))
      if (result.success) return result.data
    } catch { /* Only localized field guidance is shown. */ }
    invalid(field)
    return undefined
  }
  return <form className="space-y-4" onSubmit={event => {
    event.preventDefault()
    const executable = command.current?.value.trim() ?? ""
    if (!/^(?:[A-Za-z]:[\\/]|\/|\\\\[^\\])/u.test(executable)) { invalid(command.current); return }
    const argv = read(args.current, argsSchema, "[]"), environment = read(settings.current, settingsSchema, "{}")
    if (!argv || !environment) return
    const selected = useCredential ? chosen : undefined
    if (useCredential && !selected) { credential.current?.focus(); setCredentialOpen(true); return }
    onSubmit({ method: "acp", label: name.current?.value.trim() ?? "", manual: { command: executable, args: argv, environment,
      ...(selected ? { credential: { connectionId: selected.connectionId, providerId: selected.providerId } } : {}) } })
  }}>
    <p className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.acpManualHint")}</p>
    <div className="space-y-2"><label htmlFor={id + "-name"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.name")}</label>
      <Input ref={name} id={id + "-name"} maxLength={256} autoComplete="off" className={AI_CONNECTION_FIELD_CLASS} /></div>
    <div className="space-y-2"><label htmlFor={id + "-command"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.acpCommand")}</label>
      <Input ref={command} id={id + "-command"} required maxLength={16_384} dir="ltr" autoComplete="off" className={AI_CONNECTION_FIELD_CLASS}
        onInput={event => event.currentTarget.setCustomValidity("")} /></div>
    <div className="space-y-2"><label htmlFor={id + "-args"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.acpArguments")}</label>
      <Textarea ref={args} id={id + "-args"} defaultValue="[]" maxLength={65_536} rows={3} dir="ltr" autoComplete="off" spellCheck={false}
        className={AI_CONNECTION_FIELD_CLASS} onInput={event => event.currentTarget.setCustomValidity("")} /></div>
    <div className="space-y-2"><label htmlFor={id + "-settings"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.acpEnvironment")}</label>
      <Textarea ref={settings} id={id + "-settings"} defaultValue="{}" maxLength={65_536} rows={3} dir="ltr" autoComplete="off" spellCheck={false}
        className={AI_CONNECTION_FIELD_CLASS} onInput={event => event.currentTarget.setCustomValidity("")} /></div>
    {credentials.length || useCredential ? <div className="space-y-2">
      <label htmlFor={id + "-use-credential"} className={AI_CONNECTION_COPY_CLASS + " flex min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] cursor-pointer items-center gap-3"}>
        <Switch id={id + "-use-credential"} checked={useCredential} onCheckedChange={setUseCredential} />
        {t("settings.aiConnections.apiKey")}
      </label>
      {useCredential ? <div className="space-y-2">
        <label htmlFor={id + "-credential"} className={AI_CONNECTION_COPY_CLASS + " flex min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] items-center"}>{t("settings.aiConnections.connection")}</label>
        <Select value={chosen ? credentialId : ""} onValueChange={setCredentialId} open={credentialOpen} onOpenChange={setCredentialOpen}>
          <SelectTrigger ref={credential} id={id + "-credential"} className={AI_CONNECTION_FIELD_CLASS + " w-full min-w-0"}><SelectValue placeholder={t("settings.aiConnections.choose")} /></SelectTrigger>
          <SelectContent>{credentials.map(option => <SelectItem key={option.connectionId} value={option.connectionId}>{option.label}</SelectItem>)}</SelectContent>
        </Select>
      </div> : null}
    </div> : null}
    <Button type="submit" className={AI_CONNECTION_CONTROL_CLASS}>{t("settings.aiConnections.save")}</Button>
  </form>
}
