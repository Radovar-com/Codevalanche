"use client"

import { Button } from "@/components/ui/button"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { isCodevalancheRunSignInFailureBody } from "@/lib/localization/codevalancheRunStatusCopy.ts"
import { CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT } from "./codevalancheStudioNavigationEvents"

/**
 * Q49 — a run that failed because the harness is no longer signed in says so,
 * and offers the way there.
 *
 * Measured on 0.2.7811 (25 Sep 2026): a Claude run died in 1.4 s with "Failed
 * to authenticate: OAuth session expired" and the conversation said only that
 * the CLI "ended the run without explaining why". The failure line now reads
 * the sign-in sentence (`studio.runStatus.failureClaudeSignIn` / `…CodexSignIn`
 * / `…SignInRequired`), and this button opens Settings ▸ AI Providers, where the
 * CLI's sign-in lives. It renders nothing for any other message.
 */
export function CodevalancheStudioRunFailureSignInAction(input: { body: string }) {
  const { translator, t } = useCodevalancheStudioLocalization()
  if (!isCodevalancheRunSignInFailureBody(input.body, translator)) return null
  return (
    <div className="mt-2 flex">
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="studio-chat-message-open-ai-providers"
        onClick={() => {
          window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, {
            detail: { section: "providers" },
          }))
        }}
      >
        {t("studio.runStatus.openAiProviders")}
      </Button>
    </div>
  )
}
