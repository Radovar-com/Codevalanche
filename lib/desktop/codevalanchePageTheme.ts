/** Read the effective Studio palette and keep the authored HTML intact when exporting it. */
import { pageDocumentDefaults } from "./codevalanchePageDefaults.ts"
import tokens from "./codevalanchePageTokens.json" with { type: "json" }
import { applyCodevalancheAppearanceState, getCodevalancheAppearanceSnapshot } from "../ui/codevalancheAppearanceRuntime.ts"
export const CODEVALANCHE_PAGE_TOKENS = tokens
export type CodevalanchePageTheme = Record<keyof typeof CODEVALANCHE_PAGE_TOKENS, string>
export type CodevalanchePageThemes = { light: CodevalanchePageTheme; dark: CodevalanchePageTheme }

export function readCodevalanchePageTheme(root: HTMLElement = document.documentElement): CodevalanchePageTheme {
  const computed = getComputedStyle(root)
  const result = {} as CodevalanchePageTheme
  const mono = document.createElement("code")
  mono.hidden = true
  mono.style.fontFamily = "var(--codevalanche-code-font-family, var(--font-mono, monospace))"
  root.appendChild(mono)
  for (const key of Object.keys(CODEVALANCHE_PAGE_TOKENS) as (keyof CodevalanchePageTheme)[]) {
    const value = computed.getPropertyValue(CODEVALANCHE_PAGE_TOKENS[key]).trim()
    result[key] = key === "--page-font-mono" ? getComputedStyle(mono).fontFamily
      : value || (key === "--page-font" ? getComputedStyle(document.body).fontFamily : "")
  }
  mono.remove()
  return result
}

export function readCodevalanchePageThemes(): CodevalanchePageThemes {
  const classes = document.documentElement.classList
  const dark = classes.contains("dark")
  const active = readCodevalanchePageTheme()
  if (document.documentElement.hasAttribute("data-theme-variant")) {
    const probe = document.createElement("div")
    probe.hidden = true
    document.body.appendChild(probe)
    try {
      applyCodevalancheAppearanceState({ ...getCodevalancheAppearanceSnapshot(), variant: dark ? "light" : "dark" }, probe)
      const opposite = readCodevalanchePageTheme(probe)
      return dark ? { light: opposite, dark: active } : { light: active, dark: opposite }
    } finally { probe.remove() }
  }
  // Static renderers can have CSS themes without the application appearance runtime.
  classes.toggle("dark", !dark)
  try {
    const opposite = readCodevalanchePageTheme()
    return dark ? { light: opposite, dark: active } : { light: active, dark: opposite }
  } finally { classes.toggle("dark", dark) }
}

export function codevalanchePageThemeCss(theme: CodevalanchePageTheme, mode: "light" | "dark"): string {
  const declarations = [`color-scheme:${mode}`]
  for (const key of Object.keys(CODEVALANCHE_PAGE_TOKENS) as (keyof CodevalanchePageTheme)[]) {
    const value = theme[key]
    if (value && value.length <= 512 && !/[<>;{}\\]/u.test(value) && !Array.from(value).some(char => char.charCodeAt(0) < 32)) declarations.push(`${key}:${value}`)
  }
  return `:root{${declarations.join(";")}}`
}

export function exportCodevalanchePageHtml(source: string, themes = readCodevalanchePageThemes()): string {
  const css = pageDocumentDefaults(source) + codevalanchePageThemeCss(themes.light, "light")
    + "@media (prefers-color-scheme:dark){" + codevalanchePageThemeCss(themes.dark, "dark") + "}"
  const prefix = /^(?:\s|<!--(?:(?!-->)[\s\S])*-->)*(?:<!doctype\s+html(?:[^>"']|"[^"]*"|'[^']*')*>\s*)?(?:<html(?:\s(?:[^>"']|"[^"]*"|'[^']*')*|)>\s*)?(?:<head(?:\s(?:[^>"']|"[^"]*"|'[^']*')*|)>|)/iu.exec(source)?.[0] ?? ""
  return prefix + "<style>" + css + "</style>" + source.slice(prefix.length)
}
