"use client"

import { codevalancheSettingsInlineEscape } from "@/app/studio/settings/_components/codevalancheSettingsInlineEscape"
import { useId, useRef, useState } from "react"
import { Check, Eye, EyeOff, Globe, Server, X } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { translateCodevalancheSettings as t, translateCodevalancheSettingsMessage as translateMessage } from "@/lib/localization/codevalancheSettingsLocalization"
import type { AiConnectionsAction, AiConnectionsConnectValues, AiConnectionsOffer, AiConnectionsAcpCredentialOption } from "./aiConnectionsUiContracts"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS, AI_CONNECTION_FIELD_CLASS } from "./aiConnectionsPresentation"
import { CodevalancheProviderOfficialAction } from "./CodevalancheProviderOfficialAction"
import { AiConnectionAcpManualForm } from "./AiConnectionAcpManualForm"
import { AiConnectionDedicatedFields } from "./AiConnectionDedicatedFields"
import { normalizeCodevalancheCompatibleCloudBaseUrl } from "@/lib/ai/codevalancheCompatibleCloudEndpointPolicy"
import { validateCodevalancheDesktopProviderBaseUrlOverride } from "@/lib/desktop/codevalancheDesktopProviderEndpointPolicy"
import { InlineError } from "@/components/ui/screen-states"

const COMPATIBLE_CLOUD_PRESETS = [
  { label: "OpenRouter", url: "https://openrouter.ai/api/v1" },
  { label: "Groq", url: "https://api.groq.com/openai/v1" },
  { label: "Together AI", url: "https://api.together.xyz/v1" },
  { label: "Fireworks", url: "https://api.fireworks.ai/inference/v1" },
] as const

const LOCAL_ENDPOINT_PRESETS = [
  { label: "Ollama", url: "http://127.0.0.1:11434/v1" },
  { label: "LM Studio", url: "http://127.0.0.1:1234/v1" },
  { label: "vLLM", url: "http://127.0.0.1:8000/v1" },
] as const

/** The writer accepts a local server only at an address of this PC. Said beside the field, with the typed address
 * kept: its refusal came back as "The action could not be completed. Try again" on a form that had closed. */
const localEndpointRefused = (endpoint: string) => validateCodevalancheDesktopProviderBaseUrlOverride("openai-compatible-local", endpoint) !== null

/** Uncontrolled secret fields never write a value attribute or a React state snapshot. */
export function AiConnectionConnectFields({ offer, onSubmit, acpCredentials, onAddApiKey }: {
  offer: AiConnectionsOffer
  onSubmit: (values: AiConnectionsConnectValues) => void
  acpCredentials?: readonly AiConnectionsAcpCredentialOption[]
  onAddApiKey?: () => void
}) {
  const id = useId()
  const nameRef = useRef<HTMLInputElement>(null)
  const secretRef = useRef<HTMLInputElement>(null)
  const endpointRef = useRef<HTMLInputElement>(null)
  const [invalidEndpoint, setInvalidEndpoint] = useState(false)
  const [showSecret, setShowSecret] = useState(false)
  const cloud = offer.driverId === "openai-compatible-cloud"
  if (offer.method === "acp" && offer.manualAcp) return <AiConnectionAcpManualForm onSubmit={onSubmit} credentials={acpCredentials} />
  if (offer.method === "acp" && offer.dedicatedAgent) return <AiConnectionDedicatedFields offer={offer} onSubmit={onSubmit} credentials={acpCredentials} onAddApiKey={onAddApiKey} />
  return <form className="space-y-4 rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_40%,var(--cv-surface))] p-4" onSubmit={event => {
    event.preventDefault()
    const label = nameRef.current?.value.trim() ?? ""
    if (offer.method === "api_key") {
      // A key copied from a provider's dashboard often brings a space or a line break along. The native store (and its
      // contract, SecretValueSchema) refuses a key with blanks at either end, and in this Add form that refusal came after
      // the connection row was already made: the person saw only "operation failed" and kept a keyless duplicate. No
      // provider key starts or ends with a blank, so the edges are trimmed here. RETIRED HERE: the raw, untrimmed value.
      const secret = (secretRef.current?.value ?? "").trim()
      if (!secret) { secretRef.current?.focus(); return }
      let runConfig: Extract<AiConnectionsConnectValues, { method: "api_key" }>["runConfig"]
      if (cloud) {
        try { runConfig = { baseUrl: normalizeCodevalancheCompatibleCloudBaseUrl(endpointRef.current?.value.trim()), protocol: "chat_completions" } }
        catch { setInvalidEndpoint(true); endpointRef.current?.focus(); return }
      }
      if (secretRef.current) secretRef.current.value = ""
      onSubmit({ method: "api_key", label, secret, ...(runConfig ? { runConfig } : {}) })
    } else if (offer.method === "local") {
      const endpoint = endpointRef.current?.value.trim() ?? offer.endpoint ?? ""
      if (offer.requiresEndpoint && localEndpointRefused(endpoint)) { setInvalidEndpoint(true); endpointRef.current?.focus(); return }
      onSubmit({ method: "local", label, endpoint })
    } else if (offer.method === "acp") onSubmit({ method: "acp", label })
    else onSubmit({ method: "official_login", label })
  }}>
    {cloud ? <p className={AI_CONNECTION_COPY_CLASS}>{translateMessage(offer.description)}</p> : null}
    {cloud ? <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {COMPATIBLE_CLOUD_PRESETS.map(preset => (
          <Button
            key={preset.label}
            type="button"
            variant="outline"
            className={AI_CONNECTION_CONTROL_CLASS + " px-2.5 sm:min-h-[30px]"}
            onClick={() => {
              if (endpointRef.current) endpointRef.current.value = preset.url
              if (nameRef.current && !nameRef.current.value.trim()) nameRef.current.value = preset.label
              setInvalidEndpoint(false)
            }}
          >
            <Globe aria-hidden className="size-3.5 text-[var(--cv-fg-muted)]" />
            <span>{preset.label}</span>
          </Button>
        ))}
      </div>
      <label htmlFor={id + "-endpoint"} className="block text-platform-caption font-medium text-[var(--cv-fg)]">{t("settings.aiConnections.compatibleCloudEndpoint")}</label>
      <Input ref={endpointRef} id={id + "-endpoint"} type="url" maxLength={2048} autoComplete="off" required dir="ltr" placeholder="https://openrouter.ai/api/v1"
        aria-invalid={invalidEndpoint || undefined} aria-describedby={invalidEndpoint ? id + "-endpoint-error" : undefined}
        onChange={() => setInvalidEndpoint(false)} className={AI_CONNECTION_FIELD_CLASS + " font-mono"} />
      {invalidEndpoint ? <InlineError id={id + "-endpoint-error"}>{t("settings.aiConnections.compatibleCloudEndpointInvalid")}</InlineError> : null}
    </div> : null}
    {offer.method === "api_key" ? <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id + "-key"} className="text-platform-caption font-medium text-[var(--cv-fg)]">{t("settings.aiConnections.apiKey")}</label>
        {offer.officialHelp ? <CodevalancheProviderOfficialAction {...offer.officialHelp} /> : null}
      </div>
      <div className="flex items-center gap-1.5">
        <Input ref={secretRef} id={id + "-key"} type={showSecret ? "text" : "password"} autoComplete="new-password" spellCheck={false} dir="ltr" required className={AI_CONNECTION_FIELD_CLASS + " min-w-0 flex-1 font-mono"} />
        <Button
          type="button"
          variant="outline"
          className={AI_CONNECTION_CONTROL_CLASS + " shrink-0 px-2.5"}
          aria-label={t(showSecret ? "settings.aiConnections.hideApiKey" : "settings.aiConnections.showApiKey")}
          onClick={() => setShowSecret(current => !current)}
        >
          {showSecret ? <EyeOff aria-hidden className="size-4" /> : <Eye aria-hidden className="size-4" />}
        </Button>
      </div>
    </div> : null}
    {offer.method === "local" && offer.requiresEndpoint ? <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {LOCAL_ENDPOINT_PRESETS.map(preset => (
          <Button
            key={preset.label}
            type="button"
            variant="outline"
            className={AI_CONNECTION_CONTROL_CLASS + " px-2.5 sm:min-h-[30px]"}
            onClick={() => {
              if (endpointRef.current) endpointRef.current.value = preset.url
              setInvalidEndpoint(false)
            }}
          >
            <Server aria-hidden className="size-3.5 text-[var(--cv-fg-muted)]" />
            <span>{preset.label}</span>
          </Button>
        ))}
      </div>
      <label htmlFor={id + "-endpoint"} className="block text-platform-caption font-medium text-[var(--cv-fg)]">{t("settings.aiConnections.endpoint")}</label>
      <Input ref={endpointRef} id={id + "-endpoint"} defaultValue={offer.endpoint ?? ""} type="url" autoComplete="off" required dir="ltr" className={AI_CONNECTION_FIELD_CLASS + " font-mono"}
        aria-invalid={invalidEndpoint || undefined} aria-describedby={invalidEndpoint ? id + "-endpoint-error" : undefined} onChange={() => setInvalidEndpoint(false)} />
      {invalidEndpoint ? <InlineError id={id + "-endpoint-error"}>{t("settings.aiConnections.localEndpointInvalid")}</InlineError> : null}
    </div> : null}
    {offer.nameField !== false ? <div className="space-y-2">
      <label htmlFor={id + "-name"} className="block text-platform-caption font-medium text-[var(--cv-fg)]">{t("settings.aiConnections.name")}</label>
      <Input ref={nameRef} id={id + "-name"} maxLength={offer.nameField?.maxLength ?? 256} autoComplete="off" placeholder={offer.title} aria-describedby={id + "-name-hint"} className={AI_CONNECTION_FIELD_CLASS} />
      <p id={id + "-name-hint"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.optionalName")}</p>
    </div> : null}
    {offer.submitNotice ? <p className={AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-submit-notice">{translateMessage(offer.submitNotice)}</p> : null}
    <Button type="submit" className={AI_CONNECTION_CONTROL_CLASS}>{offer.submitLabel ? translateMessage(offer.submitLabel) : t(offer.method === "official_login" ? "settings.aiConnections.signIn" : "settings.aiConnections.save")}</Button>
  </form>
}

function cloudEndpointMoved(from: string, to: string): boolean {
  try { return normalizeCodevalancheCompatibleCloudBaseUrl(to.trim()) !== normalizeCodevalancheCompatibleCloudBaseUrl(from.trim()) }
  catch { return false }
}

export function AiConnectionActionFields({ action, onSubmit, onCancel, inlineName = false }: {
  action: Exclude<AiConnectionsAction, { input: "none" }>
  onSubmit: (value: string, secret?: string) => void
  onCancel: () => void
  inlineName?: boolean
}) {
  const id = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const newKeyRef = useRef<HTMLInputElement>(null)
  // The typed address: refused as it stands, or another one than the saved key was given to.
  const [endpointState, setEndpointState] = useState<"ok" | "invalid" | "moved">("ok")
  const invalidEndpoint = endpointState === "invalid", moved = endpointState === "moved"
  const secret = action.input === "secret"
  const needsKey = (value: string) => action.input === "endpoint" && action.keyForNewEndpoint === true && cloudEndpointMoved(action.initialValue, value)
  const cloud = action.input === "endpoint" && action.publicCloud
  const label = secret ? t("settings.aiConnections.apiKey") : action.input === "endpoint" ? t(cloud ? "settings.aiConnections.compatibleCloudEndpoint" : "settings.aiConnections.endpoint") : t("settings.aiConnections.name")
  return <form className={inlineName ? "flex min-w-0 items-center gap-2" : "space-y-3"} {...codevalancheSettingsInlineEscape(inlineName)} onKeyDown={event => {
    if (inlineName && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel() }
  }} onSubmit={event => {
    event.preventDefault()
    const value = inputRef.current?.value ?? ""
    if (!value.trim()) { inputRef.current?.focus(); return }
    if (cloud) {
      let endpoint: string
      try { endpoint = normalizeCodevalancheCompatibleCloudBaseUrl(value.trim()) }
      catch { setEndpointState("invalid"); inputRef.current?.focus(); return }
      if (!needsKey(endpoint)) { onSubmit(endpoint); return }
      const newKey = newKeyRef.current?.value.trim() ?? ""
      if (!newKey) { setEndpointState("moved"); newKeyRef.current?.focus(); return }
      if (newKeyRef.current) newKeyRef.current.value = ""
      onSubmit(endpoint, newKey)
      return
    }
    if (action.input === "endpoint" && localEndpointRefused(value.trim())) { setEndpointState("invalid"); inputRef.current?.focus(); return }
    if (secret && inputRef.current) inputRef.current.value = ""
    // Replace key trims too, for the same reason as the Add form above: a pasted key with a space at either end was
    // refused by the native store every time, with no hint why. RETIRED HERE: `secret ? value : value.trim()`.
    onSubmit(value.trim())
  }}>
    <label htmlFor={id} className={inlineName ? "sr-only" : AI_CONNECTION_COPY_CLASS}>{label}</label>
    <Input ref={inputRef} autoFocus={inlineName} id={id} type={secret ? "password" : action.input === "endpoint" ? "url" : "text"}
      {...(!secret && "initialValue" in action ? { defaultValue: action.initialValue } : {})}
      {...(cloud ? { maxLength: 2048, dir: "ltr" } : {})}
      autoComplete={secret ? "new-password" : "off"} required onChange={event => setEndpointState(needsKey(event.currentTarget.value) ? "moved" : "ok")}
      aria-invalid={invalidEndpoint || undefined} aria-describedby={invalidEndpoint ? id + "-error" : undefined} className={inlineName ? "h-10 min-w-0 flex-1 text-platform-body-lg cv-ai-type-caption" : AI_CONNECTION_FIELD_CLASS} />
    {invalidEndpoint ? <InlineError id={id + "-error"}>{t(cloud ? "settings.aiConnections.compatibleCloudEndpointInvalid" : "settings.aiConnections.localEndpointInvalid")}</InlineError> : null}
    {moved ? <div className="space-y-2">
      <label htmlFor={id + "-new-key"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.apiKey")}</label>
      <Input ref={newKeyRef} id={id + "-new-key"} type="password" autoComplete="new-password" spellCheck={false} dir="ltr" required
        aria-describedby={id + "-new-key-hint"} className={AI_CONNECTION_FIELD_CLASS} />
      <p id={id + "-new-key-hint"} className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.compatibleCloudKeyForNewEndpoint")}</p>
    </div> : null}
    <div className={inlineName ? "flex shrink-0 items-center gap-1" : "flex flex-wrap gap-2"}>
      <Button type="submit" variant={inlineName ? "secondary" : "default"} size={inlineName ? "icon" : undefined}
        className={inlineName ? "h-10 w-10 shrink-0 rounded-cv-control" : AI_CONNECTION_CONTROL_CLASS}
        aria-label={inlineName ? t("settings.aiConnections.save") : undefined} title={inlineName ? t("settings.aiConnections.save") : undefined}>
        {inlineName ? <Check aria-hidden className="size-[var(--cv-icon)]" /> : t("settings.aiConnections.save")}
      </Button>
      <Button type="button" variant="ghost" size={inlineName ? "icon" : undefined}
        className={inlineName ? "h-10 w-10 shrink-0 rounded-cv-control" : AI_CONNECTION_CONTROL_CLASS} onClick={onCancel}
        aria-label={inlineName ? t("settings.aiConnections.cancel") : undefined} title={inlineName ? t("settings.aiConnections.cancel") : undefined}>
        {inlineName ? <X aria-hidden className="size-[var(--cv-icon)]" /> : t("settings.aiConnections.cancel")}
      </Button>
    </div>
  </form>
}
