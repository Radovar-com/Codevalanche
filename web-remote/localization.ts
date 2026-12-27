import { matchCodevalancheSystemLocale } from '../lib/localization/codevalancheSystemLocaleMatch.ts'
import texts from './texts.generated.json' with { type: 'json' }

// Written by `node scripts/texts/texts.mjs build` from lib/localization/texts:
// the web remote ships only its own texts, never a whole language.
export type WebRemoteLocale = keyof typeof texts
export type WebRemoteCopyKey = keyof (typeof texts)['en']
export type WebRemoteTranslator = (key: WebRemoteCopyKey, values?: { time?: string }) => string
export const WEB_REMOTE_LOCALES = Object.keys(texts) as WebRemoteLocale[]
export function resolveWebRemoteLocale(input: string): WebRemoteLocale {
  return matchCodevalancheSystemLocale(input)?.tag ?? 'en'
}
export function createWebRemoteTranslator(locale: WebRemoteLocale): WebRemoteTranslator {
  return (key, values) => {
    let value: string = texts[locale][key]
    if (values?.time !== undefined) value = value.replaceAll('{time}', values.time)
    return value
  }
}
