"use client"

import { LabeledDivider } from "@/components/ui/labeled-divider"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

/** The "New" line above the first unread answer (owner, 8 Nov 2026), a small wave as in SPEC-SINCRONIZARE. */
export function CodevalancheStudioNewMessagesDivider() {
  const { t } = useCodevalancheStudioLocalization()
  return <LabeledDivider label={t("studio.chat.newMessages")} tone="accent" shape="wavy" data-testid="studio-chat-new-divider" className="mb-4" />
}
