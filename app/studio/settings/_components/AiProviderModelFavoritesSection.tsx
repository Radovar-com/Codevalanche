"use client"
import { useEffect, useRef, useState } from "react"
import { Plus, X } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { ProviderIcon } from "@/app/studio/_components/ProviderIcon"
import { showStudioFeedbackToast } from "@/app/_components/studioFeedbackToast"
import { useCodevalancheSettingsProviderCatalogSnapshot } from "./SettingsProviderCatalogState"
import { CodevalancheFavoriteModelMenu, type CodevalancheFavoriteModelMenuChoice } from "./CodevalancheFavoriteModelMenu"
import { useCodevalancheSettingsPointerReorder } from "./useCodevalancheSettingsPointerReorder"
import { isCodevalancheStudioRetiredPickerModel, listCodevalancheStudioModelAccountChoices, listCodevalancheStudioModelHarnessChoices } from "@/app/studio/_components/codevalancheStudioModelPickerCatalog"
import { getCodevalancheStudioModelBrandDriverId } from "@/app/studio/_components/codevalancheStudioModelPickerGroups"
import { describeCodevalancheStudioFavoriteHarness, describeCodevalancheStudioFavoriteSource, listCodevalancheStudioFavoriteCatalogOptions, resolveCodevalancheStudioModelFavorite } from "@/app/studio/_components/codevalancheStudioModelFavorites"
import {
  CODEVALANCHE_MODEL_FAVORITES_MAX, codevalancheModelFavoriteKey, commitCodevalancheModelFavorite,
  moveCodevalancheModelFavorite, removeCodevalancheModelFavorite, restoreCodevalancheModelFavorite,
  type CodevalancheModelFavorite, type CodevalancheModelFavoritesPreference, type CodevalancheModelFavoritesUpdate,
} from "@/lib/desktop/settings/modelFavoritesSettings"
import type { CodevalancheHarnessId } from "@/lib/ai/codevalancheHarnessRegistry"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_GROUP_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"

/**
 * One centered card per favorite: the provider mark sits above the name,
 * while long names and their source remain available through the card's title.
 */
const FAVORITE_CARD_CLASS = "flex min-h-24 w-full min-w-0 flex-col items-center justify-center gap-2 rounded-xl px-2 py-2 text-center"
const FAVORITE_LOGO_BOX_CLASS = "flex h-6 w-6 shrink-0 items-center justify-center"
function FavoriteCardContent(input: { provider: ReturnType<typeof getCodevalancheStudioModelBrandDriverId>; name: string; source: string | null; unavailable: boolean }) {
  return <><span className={FAVORITE_LOGO_BOX_CLASS} data-testid="codevalanche-model-favorite-logo"><ProviderIcon provider={input.provider} className="h-6 w-6" /></span>
    <span className="block w-full min-w-0"><span className="block truncate text-platform-body-lg cv-ai-type-caption font-medium">{input.name}</span>
      {input.source ? <span className="block truncate text-platform-body-lg cv-ai-type-caption text-[var(--cv-fg-muted)]">{input.source}</span>
        : input.unavailable ? <span className="block truncate text-platform-body-lg cv-ai-type-caption text-[var(--cv-danger)]">{settingsT("settings.favorites.unavailable")}</span> : null}
      {input.unavailable && input.source ? <span className="sr-only">{settingsT("settings.favorites.unavailable")}</span> : null}</span></>
}

export function AiProviderModelFavoritesSection(input: {
  preference: CodevalancheModelFavoritesPreference | null
  disabled: boolean
  onChange: (next: CodevalancheModelFavoritesUpdate) => Promise<boolean>
}) {
  const snapshot = useCodevalancheSettingsProviderCatalogSnapshot()
  const [pending, setPending] = useState(false)
  const live = useRef(true), writer = useRef(input.onChange)
  const saving = useRef(false), heading = useRef<HTMLHeadingElement>(null)
  const cardRefs = useRef(new Map<string, HTMLButtonElement>())
  writer.current = input.onChange
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  const models = listCodevalancheStudioFavoriteCatalogOptions(snapshot?.presentation)
  const preference = input.preference
  const disabled = input.disabled || pending || !preference
  const isUnavailable = !snapshot || Boolean(snapshot.answerError)
  const resolve = (item: CodevalancheModelFavorite) => resolveCodevalancheStudioModelFavorite({ favorite: item, options: models, connections: snapshot?.presentation?.connections })
  function choicesFor(slot?: CodevalancheModelFavorite): CodevalancheFavoriteModelMenuChoice[] {
    return models.flatMap(option => {
      const source = describeCodevalancheStudioFavoriteSource(option)
      const harnesses = listCodevalancheStudioModelHarnessChoices(option)
      // Two or more accounts at one provider: one choice per account, so a
      // favorite runs on the account it was saved for (owner, 24 Nov 2026).
      const accounts = listCodevalancheStudioModelAccountChoices(option)
      const targets: CodevalancheFavoriteModelMenuChoice["target"][] = accounts.length > 1
        ? accounts.map(account => ({ modelId: option.id, accountId: account.connectionId }))
        : [{ modelId: option.id },
          ...(harnesses.length > 1 ? harnesses.map(harness => ({ modelId: option.id, harnessId: harness.harnessId as CodevalancheHarnessId })) : [])]
      return targets.map(target => {
        const selectedHarness = target.harnessId ? harnesses.find(harness => harness.harnessId === target.harnessId)?.label : null
        const account = target.accountId ? accounts.find(entry => entry.connectionId === target.accountId)?.label ?? null : null
        const resolution = resolve({ id: slot?.id ?? "new", ...target })
        const alreadySaved = Boolean(preference?.items.some(item => item.id !== slot?.id && codevalancheModelFavoriteKey(item) === codevalancheModelFavoriteKey(target)))
        return { target, option, detail: [account ?? source, selectedHarness, resolution.selection === null ? settingsT("settings.favorites.unavailable") : null].filter(Boolean).join(" · ") || null,
          disabled: isUnavailable || isCodevalancheStudioRetiredPickerModel(option) || alreadySaved,
          disabledReason: alreadySaved ? "saved" as const : "unavailable" as const }
      })
    })
  }
  async function save(next: CodevalancheModelFavoritesUpdate): Promise<boolean> {
    if (disabled || saving.current || !live.current) return false
    saving.current = true
    heading.current?.focus({ preventScroll: true })
    setPending(true)
    try {
      const ok = await writer.current(next)
      if (!live.current) return false
      if (!ok) showStudioFeedbackToast({ kind: "error", message: settingsT("settings.favorites.saveFailed") })
      return ok
    } catch {
      if (live.current) showStudioFeedbackToast({ kind: "error", message: settingsT("settings.favorites.saveFailed") })
      return false
    } finally { saving.current = false; if (live.current) setPending(false) }
  }
  async function choose(target: CodevalancheFavoriteModelMenuChoice["target"], slot?: CodevalancheModelFavorite) {
    if (slot && codevalancheModelFavoriteKey(slot) === codevalancheModelFavoriteKey(target)) return
    const id = slot?.id ?? (typeof crypto.randomUUID === "function" ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join(""))
    if (await save(current => commitCodevalancheModelFavorite(current, target, id, Boolean(slot)))) refocus(cardRefs.current, id)
  }
  /** Pending controls leave a stable heading; restore only if focus stayed with this operation. */
  function refocus(refs: Map<string, HTMLButtonElement>, id: string) {
    requestAnimationFrame(() => { if (live.current && (document.activeElement === document.body || document.activeElement === heading.current)) refs.get(id)?.focus() })
  }
  /** Undo re-applies against the CURRENT field; when newer edits leave no room it says so instead of a silent no-op. */
  function undo(update: (current: CodevalancheModelFavoritesPreference) => CodevalancheModelFavoritesPreference) {
    if (!live.current) return
    let applied = true
    void save(current => { const next = update(current); applied = next !== current; return next }).then(ok => {
      if (ok && !applied && live.current) showStudioFeedbackToast({ kind: "error", message: settingsT("settings.favorites.undoUnavailable") })
    })
  }
  async function remove(item: CodevalancheModelFavorite, index: number) {
    if (!await save(current => removeCodevalancheModelFavorite(current, item.id))) return
    showStudioFeedbackToast({ kind: "success", message: settingsT("settings.favorites.removed"), action: {
      label: settingsT("settings.favorites.undo"), onClick: () => undo(current => restoreCodevalancheModelFavorite(current, item, index)),
    } })
  }
  async function move(id: string, index: number, target: number) {
    if (!preference || target < 0 || target >= preference.items.length || index === target) return
    if (!await save(current => moveCodevalancheModelFavorite(current, id, target))) return
    refocus(cardRefs.current, id)
    showStudioFeedbackToast({ kind: "success", message: settingsT("settings.favorites.reordered"), action: {
      label: settingsT("settings.favorites.undo"), onClick: () => undo(current => moveCodevalancheModelFavorite(current, id, Math.min(index, current.items.length - 1))),
    } })
  }
  const reorder = useCodevalancheSettingsPointerReorder({ ids: preference?.items.map(item => item.id) ?? [], disabled, onDrop: (id, from, to) => void move(id, from, to) })
  // Owner, 12 Oct 2026: a title only; the slot count rides on the title line, not under it.
  return <section data-testid="codevalanche-model-favorites" aria-busy={pending} className={SETTINGS_GROUP_CLASS}>
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1"><h3 ref={heading} tabIndex={-1} className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.favorites.title")}</h3>
      <span className="text-platform-body-lg cv-ai-type-caption text-[var(--cv-fg-muted)]">{preference ? settingsT("settings.favorites.count", { count: preference.items.length, max: CODEVALANCHE_MODEL_FAVORITES_MAX }) : settingsT("settings.favorites.loading")}</span></div>
    {pending ? <p role="status" className="text-platform-body-lg cv-ai-type-caption">{settingsT("settings.aiConnections.working")}</p> : preference ? <div className="@container"><div {...reorder.scopeProps} data-testid="codevalanche-model-favorites-grid" className="grid grid-cols-3 gap-2 @[720px]:grid-cols-6">
      {preference.items.map((item, index) => {
        const { option, selection } = resolve(item)
        // Source and explicit harness tell two favorites of one model apart, on the card and to a screen reader.
        const entries = snapshot?.presentation?.configuredConnectionInventory?.entries ?? []
        const boundId = option?.modelChoice?.connectionId
        const candidates = option ? entries.filter(entry => entry.modelReferences.some(reference => reference.modelId === option.id)) : []
        const bound = boundId ? entries.find(entry => entry.connectionId === boundId) : candidates.length === 1 ? candidates[0] : null
        const source = bound?.label.trim() || [option ? describeCodevalancheStudioFavoriteSource(option) : null, describeCodevalancheStudioFavoriteHarness(item, option)].filter(Boolean).join(" · ") || null
        const label = [option?.label ?? item.modelId, source, selection === null ? settingsT("settings.favorites.unavailable") : null].filter(Boolean).join(" · "), name = option?.label ?? item.modelId
        return <div key={item.id} data-testid={`codevalanche-model-favorite-card-${item.id}`} {...reorder.itemProps(item.id)}
          className={cn("group/favorite relative min-w-0 rounded-xl border border-[var(--cv-border-subtle)]", reorder.draggedId === item.id && "opacity-60",
            reorder.targetId === item.id && "outline outline-2 outline-offset-2 outline-[var(--codevalanche-teal)]")}>
          {disabled ? <div className={FAVORITE_CARD_CLASS} title={label}><FavoriteCardContent provider={option ? getCodevalancheStudioModelBrandDriverId(option) : null} name={name} source={source} unavailable={selection === null} /></div> : <CodevalancheFavoriteModelMenu disabled={false} dragToReorder selected={item} choices={choicesFor(item)} onSelect={target => void choose(target, item)}>
            <Button variant="native" size="unstyled" type="button" {...reorder.gripProps(item.id)} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              aria-label={settingsT("settings.favorites.replace", { model: label })}
              onKeyDown={event => { if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return; event.preventDefault(); event.stopPropagation(); void move(item.id, index, index + (event.key === "ArrowUp" ? -1 : 1)) }}
              ref={node => { if (node) cardRefs.current.set(item.id, node); else cardRefs.current.delete(item.id) }} title={label}
              className={FAVORITE_CARD_CLASS + " touch-none cursor-grab ui-hover-surface active:cursor-grabbing"}><FavoriteCardContent provider={option ? getCodevalancheStudioModelBrandDriverId(option) : null} name={name} source={source} unavailable={selection === null} />
            </Button>
          </CodevalancheFavoriteModelMenu>}
          {!disabled ? <Button variant="native" size="unstyled" type="button" aria-label={settingsT("settings.favorites.remove", { model: label })}
            title={settingsT("settings.favorites.remove", { model: label })}
            className={cn("absolute end-1 top-1 flex h-10 w-10 items-center justify-center rounded-md bg-[var(--cv-surface)] text-[var(--cv-fg-muted)] ui-hover-surface hover:text-[var(--cv-danger)] sm:h-[var(--cv-control-sm)] sm:w-7", CARD_CONTROL_REVEAL_CLASS)}
            onClick={() => void remove(item, index)}><X className="size-[var(--cv-icon)]" /></Button> : null}
        </div>
      })}
      {!disabled && preference.items.length < CODEVALANCHE_MODEL_FAVORITES_MAX ? <CodevalancheFavoriteModelMenu disabled={false} choices={choicesFor()} onSelect={target => void choose(target)}>
        <Button variant="native" size="unstyled" type="button" data-testid="codevalanche-model-favorite-add" aria-label={settingsT("settings.favorites.add")}
          className={FAVORITE_CARD_CLASS + " border border-dashed border-[var(--cv-border-strong)] text-[var(--cv-fg-muted)] ui-hover-surface"}><span className={FAVORITE_LOGO_BOX_CLASS}><Plus aria-hidden className="size-[var(--cv-icon)]" /></span><span className="w-full min-w-0 truncate text-platform-body-lg cv-ai-type-caption">{settingsT(preference.items.length ? "settings.favorites.add" : "settings.favorites.first")}</span></Button>
      </CodevalancheFavoriteModelMenu> : null}
    </div></div> : null}
  </section>
}

/** The remove control appears on hover or keyboard focus inside the card. */
const CARD_CONTROL_REVEAL_CLASS = "opacity-0 group-hover/favorite:opacity-100 group-has-[:focus-visible]/favorite:opacity-100 data-[dragging]:opacity-100"
