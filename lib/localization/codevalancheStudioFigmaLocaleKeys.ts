// Figma tab (claude/figma-browser)
/**
 * Figma in the in-app browser (22 Oct 2026): the + menu's Figma entry, the
 * Figma tab's start screen, its floating bar, the composer's context chip and
 * the "Compare with the app" request.
 *
 * Kept beside `codevalancheStudioLocaleKeys.ts` like the panes' and polish
 * words: spread into that list as one contiguous block, with its placeholders
 * declared through it. "Figma" itself is a product name and is never
 * translated; what goes to the agent besides the person's own words is not
 * here (`lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts`).
 */
export const CODEVALANCHE_STUDIO_FIGMA_LOCALE_KEYS = [
  "studio.figma.menuHint",
  "studio.figma.menuAppPreview",
  "studio.figma.annotateUnavailable",
  "studio.figma.start.title",
  "studio.figma.start.body",
  "studio.figma.start.openFigma",
  "studio.figma.start.checking",
  "studio.figma.start.connected",
  "studio.figma.start.connectedDetail",
  "studio.figma.start.added",
  "studio.figma.start.signInRequired",
  "studio.figma.start.serverFailed",
  "studio.figma.start.codexLogin",
  "studio.figma.start.authorizing",
  "studio.figma.start.signedIn",
  "studio.figma.start.addedDetail",
  "studio.figma.start.notConnected",
  "studio.figma.start.notConnectedDetail",
  "studio.figma.start.connect",
  "studio.figma.start.waiting",
  "studio.figma.start.connectFailed",
  "studio.figma.start.linkLabel",
  "studio.figma.start.open",
  "studio.figma.start.invalidLink",
  "studio.figma.start.recent",
  "studio.figma.start.recentEmpty",
  "studio.figma.start.today",
  "studio.figma.start.yesterday",
  "studio.figma.bar.compare",
  "studio.figma.bar.switchFile",
  "studio.figma.bar.otherFile",
  "studio.figma.bar.hide",
  "studio.figma.bar.show",
  "studio.figma.chip.context",
  "studio.figma.chip.selectedScreen",
  "studio.figma.chip.remove",
  "studio.figma.compare.prompt",
  "studio.figma.compare.promptNoPreview",
  "studio.figma.compare.ready",
] as const

/** The placeholders each of these messages carries, exactly. */
export const CODEVALANCHE_STUDIO_FIGMA_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.figma.chip.context": ["label"],
}
