import { CODEVALANCHE_WEB_REMOTE_MESSAGES_AR } from '../lib/localization/bundles/arWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_DE } from '../lib/localization/bundles/deWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_EN } from '../lib/localization/bundles/enWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_ES } from '../lib/localization/bundles/esWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_FR } from '../lib/localization/bundles/frWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_HI } from '../lib/localization/bundles/hiWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_ID } from '../lib/localization/bundles/idWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_IT } from '../lib/localization/bundles/itWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_JA } from '../lib/localization/bundles/jaWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_KO } from '../lib/localization/bundles/koWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_PT_BR } from '../lib/localization/bundles/ptBRWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_RO } from '../lib/localization/bundles/roWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_RU } from '../lib/localization/bundles/ruWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_TA } from '../lib/localization/bundles/taWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_TR } from '../lib/localization/bundles/trWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_VI } from '../lib/localization/bundles/viWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_ZH_HANS } from '../lib/localization/bundles/zhHansWebRemote.ts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_ZH_HANT } from '../lib/localization/bundles/zhHantWebRemote.ts'
import type { CodevalancheStudioWebRemoteLocaleKey } from '../lib/localization/codevalancheStudioWebRemoteLocaleKeys.ts'

const bundles = {
  ar: CODEVALANCHE_WEB_REMOTE_MESSAGES_AR, de: CODEVALANCHE_WEB_REMOTE_MESSAGES_DE, en: CODEVALANCHE_WEB_REMOTE_MESSAGES_EN,
  es: CODEVALANCHE_WEB_REMOTE_MESSAGES_ES, fr: CODEVALANCHE_WEB_REMOTE_MESSAGES_FR, hi: CODEVALANCHE_WEB_REMOTE_MESSAGES_HI,
  id: CODEVALANCHE_WEB_REMOTE_MESSAGES_ID, it: CODEVALANCHE_WEB_REMOTE_MESSAGES_IT, ja: CODEVALANCHE_WEB_REMOTE_MESSAGES_JA,
  ko: CODEVALANCHE_WEB_REMOTE_MESSAGES_KO, 'pt-BR': CODEVALANCHE_WEB_REMOTE_MESSAGES_PT_BR, ro: CODEVALANCHE_WEB_REMOTE_MESSAGES_RO,
  ru: CODEVALANCHE_WEB_REMOTE_MESSAGES_RU, ta: CODEVALANCHE_WEB_REMOTE_MESSAGES_TA, tr: CODEVALANCHE_WEB_REMOTE_MESSAGES_TR, vi: CODEVALANCHE_WEB_REMOTE_MESSAGES_VI,
  'zh-Hans': CODEVALANCHE_WEB_REMOTE_MESSAGES_ZH_HANS, 'zh-Hant': CODEVALANCHE_WEB_REMOTE_MESSAGES_ZH_HANT,
} as const
export type WebRemoteLocale = keyof typeof bundles
export type WebRemoteCopyKey = CodevalancheStudioWebRemoteLocaleKey
export type WebRemoteTranslator = (key: WebRemoteCopyKey, values?: { time?: string }) => string
export const WEB_REMOTE_LOCALES = Object.keys(bundles) as WebRemoteLocale[]
export function resolveWebRemoteLocale(input: string): WebRemoteLocale {
  const match = WEB_REMOTE_LOCALES.find(locale => locale.toLowerCase() === input.toLowerCase())
  if (match) return match
  if (/^zh(?:-|$)/i.test(input)) return /(?:hant|tw|hk|mo)/i.test(input) ? 'zh-Hant' : 'zh-Hans'
  const base = input.split('-')[0]?.toLowerCase()
  return WEB_REMOTE_LOCALES.find(locale => locale.toLowerCase().split('-')[0] === base) ?? 'en'
}
export function createWebRemoteTranslator(locale: WebRemoteLocale): WebRemoteTranslator {
  return (key, values) => {
    let value: string = bundles[locale][key]
    if (values?.time !== undefined) value = value.replaceAll('{time}', values.time)
    return value
  }
}
