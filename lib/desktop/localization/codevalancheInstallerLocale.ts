import type { CodevalancheUiLocaleTag } from '../../localization/codevalancheLocaleCatalog.ts'

/** NSIS language IDs; metadata is an initial default, never a saved preference. */
const INSTALLER_LOCALES: Readonly<Record<string, CodevalancheUiLocaleTag>> = {
  '1033': 'en', '1025': 'ar', '1031': 'de', '1034': 'es', '1036': 'fr',
  '1081': 'hi', '1057': 'id', '1040': 'it', '1041': 'ja', '1042': 'ko',
  '1046': 'pt-BR', '1048': 'ro', '1049': 'ru', '1055': 'tr', '1066': 'vi',
  '2052': 'zh-Hans', '1028': 'zh-Hant',
}
export function parseCodevalancheInstallerLocale(value: string): CodevalancheUiLocaleTag | null {
  const id = value.trim()
  return /^\d{4}$/u.test(id) ? INSTALLER_LOCALES[id] ?? null : null
}
