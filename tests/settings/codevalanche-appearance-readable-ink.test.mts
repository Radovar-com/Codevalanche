import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheAppearanceFirstPaintProjection } from "../../lib/ui/codevalancheAppearanceRuntime.ts"
import { resolveCodevalancheTerminalAppearance } from "../../lib/ui/codevalanche-terminal-appearance.ts"
import { codevalancheContrastRatio, parseCodevalancheHex } from "../../lib/ui/theme-derivation.ts"
import {
  CODEVALANCHE_CODE_THEME_OPTIONS,
  DEFAULT_CODEVALANCHE_THEME_STATE,
  setCodevalancheThemeCodeThemeId,
  updateCodevalancheThemeSeeds,
  type CodevalancheThemeState,
  type CodevalancheThemeVariant,
} from "../../lib/ui/theme-state.ts"

const ratio = (left: string, right: string) => codevalancheContrastRatio(parseCodevalancheHex(left), parseCodevalancheHex(right))

function painted(state: CodevalancheThemeState, variant: CodevalancheThemeVariant) {
  const { css } = createCodevalancheAppearanceFirstPaintProjection(state).variants[variant]
  const terminal = resolveCodevalancheTerminalAppearance(state, variant).theme
  return { ink: css["--ui-text-primary"], terminal: ratio(terminal.foreground!, terminal.background!) }
}

test("a text colour that cannot be told from the surface is still painted readable", () => {
  for (const variant of ["light", "dark"] as const) {
    for (const [surface, ink] of [["#ffffff", "#ffffff"], ["#000000", "#000000"], ["#ffffff", "#ffff66"], ["#17181a", "#202226"], ["#777777", "#7a7a7a"]]) {
      const state = updateCodevalancheThemeSeeds(DEFAULT_CODEVALANCHE_THEME_STATE, variant, { surface, ink })
      const result = painted(state, variant)
      assert.ok(ratio(result.ink, surface) >= 3, `${variant} ${ink} on ${surface}: painted ${result.ink}`)
      assert.ok(result.terminal >= 2.5, `${variant} ${ink} on ${surface}: terminal ${result.terminal}`)
      assert.equal(state.seeds[variant].ink, ink, "the saved colour stays the user's")
    }
  }
})

test("a readable text colour, and every shipped theme, is painted exactly as chosen", () => {
  const own = updateCodevalancheThemeSeeds(DEFAULT_CODEVALANCHE_THEME_STATE, "light", { surface: "#ffffff", ink: "#8a5a5a" })
  assert.equal(painted(own, "light").ink, "#8a5a5a")
  for (const option of CODEVALANCHE_CODE_THEME_OPTIONS) for (const variant of option.variants) {
    const state = setCodevalancheThemeCodeThemeId(DEFAULT_CODEVALANCHE_THEME_STATE, variant, option.id)
    assert.equal(painted(state, variant).ink, state.seeds[variant].ink, `${option.id} ${variant}`)
  }
})
