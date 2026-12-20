/**
 * Settings > Browser > "Annotation screenshots" (always / ask / never), applied
 * where an annotation's attachment list is assembled.
 *
 * Client-safe on purpose: no node imports. The Inspector container calls
 * `buildCodevalanchePreviewAnnotationFiles` with the screenshot renderer and
 * the person's own attachments; the setting decides only whether the
 * screenshot of the selected element rides along. The person's attachments
 * are theirs and are never dropped here.
 *
 * "ask" without a way to ask (no confirm function, or a confirm that throws)
 * leaves the screenshot out: a screenshot costs plan usage, and the setting
 * says the person wants to be asked, so "could not ask" must not become
 * "included anyway".
 *
 * An unknown / not-yet-loaded mode (`null`) behaves as "always", which is what
 * every annotation did before the setting existed.
 */

export type CodevalanchePreviewAnnotationScreenshotMode = "always" | "ask" | "never"

export type CodevalanchePreviewAnnotationScreenshotDecision =
  | { readonly include: true; readonly decidedBy: "setting_always" | "asked_yes" }
  | { readonly include: false; readonly decidedBy: "setting_never" | "asked_no" | "ask_unavailable" }

export async function decideCodevalanchePreviewAnnotationScreenshot(input: {
  mode: CodevalanchePreviewAnnotationScreenshotMode | null | undefined
  confirm?: (() => boolean | Promise<boolean>) | null
}): Promise<CodevalanchePreviewAnnotationScreenshotDecision> {
  const mode = input.mode === "ask" || input.mode === "never" ? input.mode : "always"
  if (mode === "never") return { include: false, decidedBy: "setting_never" }
  if (mode === "always") return { include: true, decidedBy: "setting_always" }
  if (!input.confirm) return { include: false, decidedBy: "ask_unavailable" }
  try {
    const answer = await input.confirm()
    return answer === true
      ? { include: true, decidedBy: "asked_yes" }
      : { include: false, decidedBy: "asked_no" }
  } catch {
    return { include: false, decidedBy: "ask_unavailable" }
  }
}

/**
 * Assembles the files an annotation turn carries. The screenshot is rendered
 * only when the decision includes it, so "never" spends no work on an image
 * that would be thrown away, and "ask" answered no leaves no orphan blob.
 */
export async function buildCodevalanchePreviewAnnotationFiles<TFile>(input: {
  mode: CodevalanchePreviewAnnotationScreenshotMode | null | undefined
  confirm?: (() => boolean | Promise<boolean>) | null
  buildScreenshot: () => Promise<TFile | null> | TFile | null
  attachments: readonly TFile[]
}): Promise<{ files: TFile[]; screenshot: CodevalanchePreviewAnnotationScreenshotDecision }> {
  const screenshot = await decideCodevalanchePreviewAnnotationScreenshot({ mode: input.mode, confirm: input.confirm })
  const screenshotFile = screenshot.include ? await input.buildScreenshot() : null
  return {
    files: [...(screenshotFile ? [screenshotFile] : []), ...input.attachments],
    screenshot,
  }
}
