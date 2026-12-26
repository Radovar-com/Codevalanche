"use client"
import { useEffect, useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { BusyIndicator, EmptyState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { requestCodevalancheStudioRetainedWorktrees, type CodevalancheProjectsConfiguration, type CodevalancheProjectsConfigurationPatch, type CodevalancheRetainedWorktreeCopy as Copy } from "../codevalancheStudioProjectsSettingsModel.ts"

export function removableSpace(copies: readonly Copy[]) {
  return copies.reduce((sum, copy) => {
    if (copy.removable && !copy.kept && Number.isSafeInteger(copy.bytes) && copy.bytes >= 0) {
      sum.bytes += copy.bytes
      sum.partial ||= copy.partial
      sum.count++
    }
    return sum
  }, { bytes: 0, count: 0, partial: false })
}
function space(bytes: number, partial: boolean) {
  const scale = bytes >= 1e9 ? 3 : bytes >= 1e6 ? 2 : bytes >= 1000 ? 1 : 0
  return (partial ? "≥ " : "") + new Intl.NumberFormat(undefined, { style: "unit", maximumFractionDigits: 2,
    unit: ["byte", "kilobyte", "megabyte", "gigabyte"][scale], unitDisplay: "short" }).format(bytes / 1000 ** scale)
}

const key = (name: "g3bTitle" | "g3bSetup" | "g3bHeavy" | "g3bHeavyHint" | "g3bDisk" | "g3bEnvironment" | "g3bName" | "g3bValue" | "g3bRetained" | "g3bEmpty" | "g3bConfirm" | "g3bFailed") => t(`studio.projectSettings.window.${name}`)
/** Reads retained copies only while this Settings tab is mounted. No polling. */
export function ProjectSettingsWorktrees(input: { workspaceId: string; configuration: CodevalancheProjectsConfiguration; pending: boolean;
  changeConfiguration(patch: CodevalancheProjectsConfigurationPatch): Promise<boolean | undefined> | undefined }) {
  const id = useId(), config = input.configuration
  const [setup, setSetup] = useState(config.setupCommand ?? ""), [heavy, setHeavy] = useState((config.heavyCommands ?? []).join("\n")), [disk, setDisk] = useState(String(config.minFreeGb ?? 30))
  const [name, setName] = useState(""), [value, setValue] = useState("")
  const [writePhase, setWritePhase] = useState<"idle" | "saving" | "failed">("idle")
  const [copies, setCopies] = useState<Copy[] | null>(null), [confirm, setConfirm] = useState<string | null>(null)
  const [copiesFailed, setCopiesFailed] = useState(false), [loadAttempt, setLoadAttempt] = useState(0)
  const busy = writePhase === "saving" || input.pending
  const failed = writePhase === "failed"
  const workspaceId = input.workspaceId
  useEffect(() => {
    const controller = new AbortController()
    setCopies(null); setCopiesFailed(false); setConfirm(null)
    void requestCodevalancheStudioRetainedWorktrees(workspaceId, { action: "retained_worktrees" }, controller.signal).then(list => {
      if (controller.signal.aborted) return
      if (list) setCopies(list); else { setCopiesFailed(true); setCopies([]) }
    })
    return () => controller.abort()
  }, [workspaceId, loadAttempt])
  async function save(patch: CodevalancheProjectsConfigurationPatch) {
    if (busy) return
    setWritePhase("saving")
    try {
      if (await input.changeConfiguration(patch) !== true) setWritePhase("failed")
      // Both go once the variable is saved: a second Save of the kept name would replace its value with nothing.
      else if (typeof patch.agentEnv?.[name.trim()] === "string") { setName(""); setValue("") }
    }
    catch { setWritePhase("failed") }
    finally { setWritePhase(current => current === "saving" ? "idle" : current) }
  }
  async function remove(copyId: string) {
    if (busy) return
    setConfirm(null)
    setWritePhase("saving")
    try {
      const list = await requestCodevalancheStudioRetainedWorktrees(workspaceId, { action: "remove_retained_worktree", copyId })
      if (!list) {
        setWritePhase("failed")
        setCopies(null)
        setLoadAttempt(value => value + 1)
        return
      }
      setCopies(list)
    } finally { setWritePhase(current => current === "saving" ? "idle" : current) }
  }
  const total = removableSpace(copies ?? [])
  const submit = (patch: CodevalancheProjectsConfigurationPatch) => !busy ? <Button size="sm" variant="outline" onClick={() => void save(patch)}>{t("studio.core.save")}</Button> : null
  return <section data-testid="project-settings-worktrees" className={`${SETTINGS_CARD_CLASS} space-y-4 p-4`}>
    <h3 className={SETTINGS_ROW_LABEL_CLASS}>{key("g3bTitle")}</h3>
    {busy ? <BusyIndicator label={t("studio.core.loading")} /> : null}
    {failed ? <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{key("g3bFailed")}</p> : null}
    <div className="space-y-2"><label htmlFor={`${id}-setup`} className={SETTINGS_ROW_LABEL_CLASS}>{key("g3bSetup")}</label>
      <Textarea id={`${id}-setup`} value={setup} readOnly={busy} onChange={event => setSetup(event.target.value)} spellCheck={false} />
      {submit({ setupCommand: setup.trim() ? setup : null })}</div>
    <div className="space-y-2"><label htmlFor={`${id}-heavy`} className={SETTINGS_ROW_LABEL_CLASS}>{key("g3bHeavy")}</label>
      <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{key("g3bHeavyHint")}</p>
      <Textarea id={`${id}-heavy`} value={heavy} readOnly={busy} onChange={event => setHeavy(event.target.value)} spellCheck={false} />
      {submit({ heavyCommands: heavy.split(/\r?\n/u).map(v => v.trim()).filter(Boolean) })}</div>
    <div className="space-y-2"><label htmlFor={`${id}-disk`} className={SETTINGS_ROW_LABEL_CLASS}>{key("g3bDisk")}</label>
      <Input id={`${id}-disk`} type="number" min={0} value={disk} readOnly={busy} onChange={event => setDisk(event.target.value)} />
      {disk.trim() && Number.isSafeInteger(Number(disk)) && Number(disk) >= 0 ? submit({ minFreeGb: Number(disk) }) : null}</div>
    <fieldset className="space-y-2"><legend className={SETTINGS_ROW_LABEL_CLASS}>{key("g3bEnvironment")}</legend>
      <ul>{(config.agentEnvNames ?? []).map(variable => <li key={variable} className="flex items-center justify-between gap-3"><bdi dir="ltr">{variable}</bdi>
        {!busy ? <Button size="sm" variant="ghost" onClick={() => void save({ agentEnv: { [variable]: null } })}>{t("studio.projectSettings.window.folderRemove")}</Button> : null}</li>)}</ul>
      <label htmlFor={`${id}-name`}>{key("g3bName")}</label><Input id={`${id}-name`} value={name} readOnly={busy} onChange={event => setName(event.target.value)} autoComplete="off" spellCheck={false} />
      <label htmlFor={`${id}-value`}>{key("g3bValue")}</label><Input id={`${id}-value`} type="password" value={value} readOnly={busy} onChange={event => setValue(event.target.value)} autoComplete="new-password" />
      {name.trim() && !name.includes("=") ? submit({ agentEnv: { [name.trim()]: value } }) : null}
    </fieldset>
    <div className="space-y-3"><h3 className={SETTINGS_ROW_LABEL_CLASS}>{key("g3bRetained")}</h3>
      {copies && copies.length > 0 && !copiesFailed ? <p data-testid="copies-eligible" className={SETTINGS_ROW_DESCRIPTION_CLASS}>
        {t("studio.copies.eligible")} · {total.count}/{copies.length} · {space(total.bytes,total.partial)}
      </p> : null}
      {copiesFailed ? <div role="alert"><p>{key("g3bFailed")}</p>{!busy ? <Button size="sm" variant="outline" onClick={() => setLoadAttempt(value => value + 1)}>{t("studio.core.retry")}</Button> : null}</div> : null}
      {copiesFailed ? null : copies === null ? <BusyIndicator label={t("studio.core.loading")} /> : copies.length === 0 ? <EmptyState variant="inline" className={SETTINGS_ROW_DESCRIPTION_CLASS} message={key("g3bEmpty")} /> : <ul className="space-y-3">{copies.map(copy => <li key={copy.id} className="space-y-1">
        {copy.title ? <p className={SETTINGS_ROW_LABEL_CLASS}>{copy.title}</p> : null}
        <p className="break-all text-platform-caption"><bdi dir="ltr">{copy.path}</bdi></p>
        <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{new Date(copy.createdAtMs).toLocaleDateString()} · {space(copy.bytes,copy.partial)}</p>
        {!copy.removable || copy.kept ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
          {t(copy.kept === "busy" ? "studio.subscriptions.extra.inUse" : copy.kept === "local" ? "studio.copies.local"
            : copy.kept === "undelivered" ? "studio.copies.undelivered" : "studio.quota.unconfirmed")}
        </p> : null}
        {copy.removable && !copy.kept && !busy ? confirm === copy.id ? <div><p>{key("g3bConfirm")}</p><Button size="sm" variant="outline" onClick={() => void remove(copy.id)}>{t("studio.projectSettings.window.folderRemove")}</Button><Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>{t("studio.core.cancel")}</Button></div>
          : <Button size="sm" variant="ghost" onClick={() => setConfirm(copy.id)}>{t("studio.projectSettings.window.folderRemove")}</Button> : null}
      </li>)}</ul>}
    </div>
  </section>
}
