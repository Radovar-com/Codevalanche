import type { CodevalancheStudioRailSection } from "./codevalancheStudioBoardViewFormat.ts"

/** The sections whose code comes separately. Projects and Tasks are part of the first screen. */
const code: Partial<Record<CodevalancheStudioRailSection, () => Promise<unknown>>> = {
  pages: () => import("./CodevalancheStudioPagesBoard"),
  automations: () => import("./CodevalancheStudioAutomationsDialog"),
  arcade: () => import("./CodevalancheArcadeBridge"),
}

/** Fetches a section's code as the pointer or the keyboard reaches its button. Opening it reports any failure. */
export function warmCodevalancheStudioSection(section: CodevalancheStudioRailSection): void {
  void code[section]?.().catch(() => undefined)
}
