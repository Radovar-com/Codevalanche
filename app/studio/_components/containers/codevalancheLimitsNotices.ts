/**
 * Astra 85: the two limits notices (under 20% left on a fresh reading, a saved
 * Codex reset expiring within a day), raised once each in the app's own
 * notifications. Fed by the usage read the composer already makes, so no new
 * request is added. Deriving lives in codevalancheDesktopLimitsPanelModel.ts.
 */

import { showStudioFeedbackToast } from "../../../_components/studioFeedbackToast.ts"
import {
  buildCodevalancheLimitsPanelModel,
  takeUnshownCodevalancheLimitsNotices,
  type CodevalancheLimitsUsageAnswer,
} from "../../../../lib/desktop/limits/index.ts"
import type { CodevalancheTimePresentation } from "../../../../lib/localization/codevalancheTimeFormat.ts"
import type { CodevalancheTranslator } from "../../../../lib/localization/codevalancheLocaleMessages.ts"

export function raiseCodevalancheLimitsNotices(input: {
  answer: CodevalancheLimitsUsageAnswer
  nowMs: number
  translator: Pick<CodevalancheTranslator, "t">
  presentation: CodevalancheTimePresentation
  storage?: Pick<Storage, "getItem" | "setItem"> | null
  show?: typeof showStudioFeedbackToast
}): number {
  const model = buildCodevalancheLimitsPanelModel({
    answer: input.answer,
    nowMs: input.nowMs,
    t: (key, values) => input.translator.t(key, values),
    presentation: input.presentation,
  })
  const storage = input.storage === undefined ? readLocalStorage() : input.storage
  const fresh = takeUnshownCodevalancheLimitsNotices(model.notices, storage)
  const show = input.show ?? showStudioFeedbackToast
  for (const notice of fresh) show({ kind: "notice", message: notice.title, description: notice.body })
  return fresh.length
}

function readLocalStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}
