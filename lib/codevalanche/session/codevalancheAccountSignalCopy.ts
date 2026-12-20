import { translateCodevalancheSettings } from '../../localization/codevalancheSettingsLocalization.ts'
const keys = {
  receivedWithoutReference: "settings.feedback.account.receivedWithoutReference",
  identifiedAnalyticsPrivacy: "settings.feedback.account.identifiedAnalyticsPrivacy",
  identifiedSendPrivacy: "settings.feedback.account.identifiedSendPrivacy",
  analyticsSaving: "settings.feedback.account.analyticsSaving",
} as const
export type AccountSignalCopyKey = keyof typeof keys
export function accountSignalText(key: AccountSignalCopyKey): string { return translateCodevalancheSettings(keys[key]) }
