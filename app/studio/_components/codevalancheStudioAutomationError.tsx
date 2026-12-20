import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { redactCodevalancheAgentUserFacingErrorText } from "@/lib/agent/codevalancheAgentErrorPresentation.ts"
import { useId } from "react"
import { localizeCodevalancheFailure } from "@/lib/localization/codevalancheLocalizedFailure"

/** Known localized advice stays visible; diagnostic detail remains with its owner. */
export function CodevalancheStudioAutomationError(input: {
  message: string
  detail?: string | null
  className?: string
  role?: "alert"
  compact?: boolean
  /** Phrasing-only markup, for a host that renders it inside a paragraph (the shared ErrorState). */
  inline?: boolean
}) {
  const detailId = useId()
  const message = localizeCodevalancheFailure(redactCodevalancheAgentUserFacingErrorText(input.message), studioT("studio.failure.actionFailed"), studioT)
  const redactedDetail = input.detail ? localizeCodevalancheFailure(redactCodevalancheAgentUserFacingErrorText(input.detail), "", studioT) : null
  const detail = redactedDetail?.trim() === message.trim() ? null : redactedDetail
  const Box = input.inline ? "span" : "div"
  const Line = input.inline ? "span" : "p"
  const block = input.inline ? "block " : ""
  return <Box role={input.role} className={`${block}min-w-0 max-w-full [overflow-wrap:anywhere] ${input.className ?? ""}`}>
    <Line data-testid="automation-error-message" className={input.compact ? `${block}whitespace-pre-wrap text-base sm:text-platform-caption` : input.inline ? "block" : undefined}>
      {message}
    </Line>
    {detail ? <>
      <Line id={detailId} data-testid="automation-error-details"
        className={`${block}mt-1 whitespace-pre-wrap break-all text-base text-ds-neutral-500 sm:text-platform-caption`}>
        {detail}
      </Line>
    </> : null}
  </Box>
}
