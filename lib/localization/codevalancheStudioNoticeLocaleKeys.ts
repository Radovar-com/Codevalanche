/**
 * Sentences that used to be written in English beside the code that shows them:
 * the browser's notices, why Annotate is off, the preview problem list, the
 * cover descriptions and a few refusals.
 *
 * Kept beside `codevalancheStudioLocaleKeys.ts` like the Figma words: spread
 * into that list as one contiguous block, with its placeholders declared
 * through it.
 */
export const CODEVALANCHE_STUDIO_NOTICE_LOCALE_KEYS = [
  "studio.notice.browser.openedInNewTab",
  "studio.notice.browser.permissionRefused",
  "studio.notice.browser.popupRefused",
  "studio.notice.browser.navigationRefused",
  "studio.notice.annotate.turnedOff",
  "studio.notice.annotate.openPage",
  "studio.notice.annotate.needsDesktop",
  "studio.notice.annotate.startPreview",
  "studio.notice.annotate.openPreview",
  "studio.notice.annotate.localOnly",
  "studio.notice.annotate.backToPreview",
  "studio.notice.previewProblem.compile_failure",
  "studio.notice.previewProblem.connectivity_failure",
  "studio.notice.previewProblem.process_exit",
  "studio.notice.previewProblem.runtime_failure",
  "studio.notice.previewProblem.startup_failure",
  "studio.notice.previewProblem.unknown",
  "studio.notice.previewSource.log",
  "studio.notice.previewSource.page",
  "studio.notice.previewSource.session",
  "studio.notice.previewSource.transport",
  "studio.notice.cover.amber-glass",
  "studio.notice.cover.sapphire-prism",
  "studio.notice.cover.jade-titanium",
  "studio.notice.cover.amethyst-opal",
  "studio.notice.cover.basalt-bronze",
  "studio.notice.cover.crimson-glass",
  "studio.notice.cover.nordic-slate",
  "studio.notice.cover.titanium-silver",
  "studio.notice.cover.amber-dune",
  "studio.notice.cover.orbital-flux",
  "studio.notice.cover.aurora-prism",
  "studio.notice.harness.developmentOnly",
  "studio.notice.harness.ownInstall",
  "studio.notice.chat.oldTurnNotRemoved",
  "studio.notice.chat.referencesNotDelivered",
] as const

/** The placeholders each of these messages carries, exactly. */
export const CODEVALANCHE_STUDIO_NOTICE_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.notice.browser.openedInNewTab": ["url"],
  "studio.notice.browser.permissionRefused": ["permission"],
  "studio.notice.browser.popupRefused": ["url"],
  "studio.notice.browser.navigationRefused": ["url"],
  "studio.notice.harness.developmentOnly": ["harness"],
  "studio.notice.harness.ownInstall": ["harness"],
}
