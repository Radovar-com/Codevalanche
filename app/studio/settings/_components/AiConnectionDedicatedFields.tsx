"use client"

import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import type { AiConnectionsAcpCredentialOption, AiConnectionsConnectValues, AiConnectionsOffer } from "./aiConnectionsUiContracts"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS, AI_CONNECTION_FIELD_CLASS } from "./aiConnectionsPresentation"

type Choice = { value: string; label: string } & (
  | { credential: Pick<AiConnectionsAcpCredentialOption, "connectionId" | "providerId"> }
  | { nativeProviderId: "openai" | "github-copilot" }
  | { ownLogin: true }
)
const piProviders: readonly string[] = ["anthropic", "openai", "gemini", "grok"]

/** Selects an existing credential binding or the vendor's own login; never collects another key. */
export function AiConnectionDedicatedFields({ offer, onSubmit, credentials = [], onAddApiKey }: {
  offer: AiConnectionsOffer
  onSubmit: (values: AiConnectionsConnectValues) => void
  credentials?: readonly AiConnectionsAcpCredentialOption[]
  onAddApiKey?: () => void
}) {
  const id = useId(), name = useRef<HTMLInputElement>(null), method = useRef<HTMLButtonElement>(null)
  const [selection, setSelection] = useState(""), [methodOpen, setMethodOpen] = useState(false)
  const agent = offer.dedicatedAgent
  const eligible = credentials.filter(option => agent === "opencode" || agent === "muse" && option.providerId === "meta"
    || agent === "grok-build" && option.providerId === "grok"
    || agent === "pi" && piProviders.includes(option.providerId))
  const choices: Choice[] = [
    ...(agent === "grok-build" ? [{ value: "login:grok", label: t("settings.aiConnectionsDedicated.choiceLabel", { provider: "Grok", method: t("settings.aiConnections.method.official_login") }), ownLogin: true as const }] : []),
    ...(agent === "opencode" ? [
      { value: "login:openai", label: t("settings.aiConnectionsDedicated.choiceLabel", { provider: "OpenAI", method: t("settings.aiConnections.method.official_login") }), nativeProviderId: "openai" as const },
      { value: "login:github-copilot", label: t("settings.aiConnectionsDedicated.choiceLabel", { provider: "GitHub Copilot", method: t("settings.aiConnections.method.official_login") }), nativeProviderId: "github-copilot" as const },
    ] : []),
    ...eligible.map(option => ({ value: `key:${option.connectionId}:${option.providerId}`, label: option.label + " · " + t("settings.aiConnections.apiKey"),
      credential: { connectionId: option.connectionId, providerId: option.providerId } })),
  ]
  const selected = choices.find(choice => choice.value === selection)
  const selectedAvailable = selected !== undefined
  useEffect(() => { if (selection && !selectedAvailable) setSelection("") }, [selection, selectedAvailable])
  useEffect(() => { setSelection("") }, [offer.id])
  return <form className="space-y-4 rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_40%,var(--cv-surface))] p-4" onSubmit={event => {
    event.preventDefault()
    if (!selected) { method.current?.focus(); setMethodOpen(true); return }
    const label = name.current?.value.trim() ?? ""
    if (label.length > 256) { name.current?.focus(); return }
    onSubmit({ method: "acp", label, dedicated: "credential" in selected ? { credential: selected.credential }
      : "ownLogin" in selected ? {} : { nativeProviderId: selected.nativeProviderId } })
  }}>
    {choices.length ? <div className="space-y-2">
      <label htmlFor={id + "-method"} className="block text-platform-caption font-medium text-[var(--cv-fg)]">{t("settings.aiConnections.method")}</label>
      <Select value={selectedAvailable ? selection : ""} onValueChange={setSelection} open={methodOpen} onOpenChange={setMethodOpen}>
        <SelectTrigger ref={method} id={id + "-method"} className={AI_CONNECTION_FIELD_CLASS + " w-full min-w-0"}><SelectValue placeholder={t("settings.aiConnections.choose")} /></SelectTrigger>
        <SelectContent>{choices.map(choice => <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>)}</SelectContent>
      </Select>
    </div> : <p className={AI_CONNECTION_COPY_CLASS} role="status">{t("settings.navigation.needsKey")}</p>}
    <div className="space-y-2">
      <label htmlFor={id + "-name"} className="block text-platform-caption font-medium text-[var(--cv-fg)]">{t("settings.aiConnections.name")}</label>
      <Input ref={name} id={id + "-name"} maxLength={256} autoComplete="off" placeholder={offer.title} aria-describedby={id + "-name-hint"} className={AI_CONNECTION_FIELD_CLASS} />
      <p id={id + "-name-hint"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.optionalName")}</p>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      {choices.length ? <Button type="submit" className={AI_CONNECTION_CONTROL_CLASS}>{t("settings.cli.installAction", { label: offer.title })}</Button> : null}
      {!eligible.length && onAddApiKey ? <Button type="button" variant="outline" className={AI_CONNECTION_CONTROL_CLASS} onClick={onAddApiKey}>{t("settings.voice.addKey")}</Button> : null}
    </div>
  </form>
}
