"use client"

import { CARD_INSET_CLASS, CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"
import { Button } from "@/components/ui/button"

import { useEffect, useState } from "react"

import type {
  CodevalancheDesktopSettingsRestorePlan,
} from "@/lib/desktop/codevalancheDesktopSettingsRestoreDefaults"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { CodevalancheSettingsFailureText, type CodevalancheSettingsFailureNotice } from "./CodevalancheDesktopSettingsAtoms" // #191

/**
 * The per-section "Restore defaults" control.
 *
 * Renders a plan; it decides nothing. Which preferences a section owns, what
 * their defaults are, and whether the section is already at them are all
 * answered by `lib/desktop/codevalancheDesktopSettingsRestoreDefaults.ts`, which
 * a `node --test` suite can enumerate without a DOM.
 *
 * THE DEFECT THIS PREVENTS. A reset that applies on the first click is a reset
 * whose scope the user learns AFTERWARDS, from what broke. So the first click
 * only ever reveals the plan: every preference by name, its current value, the
 * value it will become, and where that default came from. The second click is
 * the one that writes, and it is labelled with the count so it cannot be
 * mistaken for the first.
 *
 * Uses the shared Button presentation while keeping the plan in its owner.
 * `tests/codevalanche-desktop-settings-restore-defaults.test.mts` renders
 * the real component through `renderToStaticMarkup` and asserts that the exact
 * preference names reach the markup — a card that promised "shows what will
 * change" and rendered a count would pass a looser test forever.
 */

const CARD_CLASS = `cv-card ${CARD_SURFACE_CLASS} p-4`
const PRIMARY_BUTTON_CLASS =
  "inline-flex h-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-[var(--cv-radius-panel)] bg-[var(--cv-fg)] px-4 text-platform-caption font-semibold text-[var(--cv-surface)] transition-colors disabled:cursor-not-allowed disabled:opacity-45"
const SECONDARY_BUTTON_CLASS =
  "inline-flex h-[var(--cv-control-md)] shrink-0 items-center justify-center rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-strong)] bg-[var(--cv-surface)] px-4 text-platform-caption font-semibold text-[var(--cv-fg)] transition-colors disabled:cursor-not-allowed disabled:opacity-45"

/**
 * Whether the second click may write.
 *
 * Pulled out of the component so a test can enumerate the refusals without a
 * DOM: a plan with nothing to change, an apply already in flight, and a store
 * that cannot be written all have to be dead, and each of the three has been a
 * separate real defect in settings screens.
 */
export function resolveCodevalancheDesktopSettingsRestoreCanApply(
  plan: { readonly canRestore: boolean },
  busy: boolean,
  blockedReason: string | null | undefined,
): boolean {
  const blocked = typeof blockedReason === "string" && blockedReason.trim() !== ""
  return plan.canRestore && !busy && !blocked
}

/**
 * The confirmation body: every preference by name, its current value, the value
 * it will become, and where that default came from.
 *
 * Exported so it can be rendered and asserted directly. A card whose promise is
 * "shows the exact preferences that will change" needs a test that reads the
 * NAMES out of the markup — one that counted rows would keep passing after
 * somebody replaced the list with a summary line.
 */
export function CodevalancheDesktopSettingsRestoreDefaultsPreview(input: {
  readonly plan: CodevalancheDesktopSettingsRestorePlan
}) {
  const changeCount = input.plan.changes.length
  return (
    <div className="rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-strong)] bg-[var(--cv-surface-raised)] p-4">
      <div className="text-platform-caption font-semibold text-[var(--cv-fg)]">
        {changeCount === 1 ? settingsT("settings.restore.1PreferenceWillChange") : settingsT("settings.restore.willChangeCount", { count: changeCount })}
      </div>
      <ul className="mt-3 space-y-2">
        {input.plan.changes.map((change) => (
          <li
            key={change.keyId}
            className="border-b border-[var(--cv-border-subtle)] pb-2 last:border-b-0 last:pb-0"
          >
            <div className="text-platform-caption font-semibold text-[var(--cv-fg)]">
              {change.label}
            </div>
            <div className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
              {change.currentLabel}
              {" → "}
              {change.defaultLabel}
            </div>
            <div className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
              {change.storeLabel}
              {" · "}
              {change.provenance}
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-platform-caption text-[var(--cv-fg-muted)]">
        {settingsT("settings.restore.nothingElseIsWrittenAccountsProviderSignIns")}</p>
    </div>
  )
}

export function CodevalancheDesktopSettingsRestoreDefaultsCard(input: {
  readonly plan: CodevalancheDesktopSettingsRestorePlan
  /** True while an apply is in flight. */
  readonly busy?: boolean
  /**
   * Why the section cannot be written right now (settings storage unavailable,
   * read-only install). Outranks the plan: a preview that cannot be applied
   * must say so before the user commits to it, not after.
   */
  readonly blockedReason?: string | null
  readonly errorMessage?: CodevalancheSettingsFailureNotice | null
  readonly onRestore: (plan: CodevalancheDesktopSettingsRestorePlan) => void
}) {
  const plan = input.plan
  const [confirming, setConfirming] = useState(false)

  // A plan that changed underneath an open confirmation is a plan the user did
  // not read. Collapse rather than apply a preview they never saw.
  useEffect(() => {
    setConfirming(false)
  }, [plan.section, plan.changes.map((change) => `${change.keyId}=${change.defaultLabel}`).join("|")])

  const blocked = typeof input.blockedReason === "string" && input.blockedReason.trim() !== ""
  const canApply = resolveCodevalancheDesktopSettingsRestoreCanApply(plan, input.busy === true, input.blockedReason)
  const disabled = !canApply
  const disabledReason = blocked ? input.blockedReason : plan.disabledReason
  const changeCount = plan.changes.length

  return (
    <section className={CARD_CLASS} aria-labelledby={`codevalanche-restore-defaults-${plan.section}`}>
      <div className="flex min-w-0 items-center justify-between gap-4">
        <div className="min-w-0">
          <h3
            id={`codevalanche-restore-defaults-${plan.section}`}
            className="text-platform-body font-semibold text-[var(--cv-fg)]"
          >
            {settingsT("settings.common.restoreDefaults")}</h3>
          {/* #133 (owner: compact Settings, no subtitles): the card is its
              heading and its button. A line appears only when the button
              cannot act, to say why. */}
          {disabled && disabledReason ? (
            <p className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]">
              {disabledReason}
            </p>
          ) : null}
          {input.errorMessage ? (
            <div role="alert" className="mt-2 text-platform-caption text-[var(--cv-danger)]">
              <CodevalancheSettingsFailureText failure={input.errorMessage} />
            </div>
          ) : null}
        </div>
        {confirming ? null : (
          <Button variant="native" size="unstyled"
            type="button"
            disabled={disabled}
            aria-disabled={disabled ? true : undefined}
            onClick={() => setConfirming(true)}
            className={SECONDARY_BUTTON_CLASS}
          >
            {settingsT("settings.common.restoreDefaults")}</Button>
        )}
      </div>

      {plan.unresolved.length > 0 ? (
        <div className={`mt-4 ${CARD_INSET_CLASS} px-4 py-3`}>
          <div className="text-platform-caption font-semibold text-[var(--cv-fg)]">
            {settingsT("settings.restore.leftAloneBecauseCodevalancheCannotResolveADefault")}</div>
          <ul className="mt-2 space-y-2">
            {plan.unresolved.map((entry) => (
              <li key={entry.keyId} className="text-platform-caption text-[var(--cv-fg-muted)]">
                <span className="font-semibold text-[var(--cv-fg-muted)]">{entry.label}</span>
                {" — "}
                {entry.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {confirming && plan.canRestore ? (
        <div className="mt-4">
          <CodevalancheDesktopSettingsRestoreDefaultsPreview plan={plan} />
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            <Button variant="native" size="unstyled"
              type="button"
              disabled={input.busy === true}
              onClick={() => setConfirming(false)}
              className={SECONDARY_BUTTON_CLASS}
            >
              {settingsT("common.cancel")}</Button>
            <Button variant="native" size="unstyled"
              type="button"
              disabled={disabled}
              aria-disabled={disabled ? true : undefined}
              onClick={() => {
                setConfirming(false)
                input.onRestore(plan)
              }}
              className={PRIMARY_BUTTON_CLASS}
            >
              {changeCount === 1
                ? settingsT("settings.restore.restore1Preference")
                : settingsT("settings.restore.restoreCount", { count: changeCount })}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  )
}
